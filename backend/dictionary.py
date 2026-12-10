"""Offline ECDICT lookup, English-only lexicon SQLite, defining-vocabulary check, and AI word cards."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import subprocess
import sys
import threading
from functools import lru_cache

from fastapi import HTTPException

from backend.ai import ai_json_en, has_cjk
from backend.config import DICT_DB, LEX_DB, LOOKUP_CACHE, ROOT, atomic_write_text
from backend.security import parse_int

# ---------------------------------------------------------------- offline dictionary (ECDICT)
DICT_MISSING = "The offline dictionary is not built yet: in the project folder run .venv/bin/python tools/build_dict.py"
DICT_TAGS = {
    "zk": "zk",
    "gk": "gk",
    "cet4": "CET-4",
    "cet6": "CET-6",
    "ky": "ky",
    "toefl": "TOEFL",
    "ielts": "IELTS",
    "gre": "GRE",
}
FORM_TYPES = {
    "p": "past tense",
    "d": "past participle",
    "i": "-ing form",
    "3": "-s form",
    "s": "plural",
    "r": "comparative",
    "t": "superlative",
}
FORM_TYPE_ORDER = ("p", "d", "i", "3", "s", "r", "t")


def _dict_norm(w: str) -> str:
    w = (w or "").lower().replace("’", "'")
    while w and not w[0].isalpha():
        w = w[1:]
    while w and not w[-1].isalpha():
        w = w[:-1]
    if w.endswith("'s"):
        w = w[:-2]
    return w


def _dict_exchange(exchange: str) -> dict[str, str]:
    out = {}
    for part in (exchange or "").split("/"):
        if ":" in part:
            typ, val = part.split(":", 1)
            out.setdefault(typ.strip(), val.strip())
    return out


def _dict_types(raw: str) -> list[str]:
    got = {ch for ch in (raw or "") if ch in FORM_TYPES}
    return [t for t in FORM_TYPE_ORDER if t in got]


def _dict_summary(row) -> dict:
    zh = [x.strip() for x in (row[2] or "").split("\\n")]
    return {
        "w": row[0],
        "phonetic": row[1] or "",
        "zh": [x for x in zh if x][:6],
        "tags": [DICT_TAGS[t] for t in (row[3] or "").split() if t in DICT_TAGS],
    }


def _dict_rows(con: sqlite3.Connection, k: str) -> list:
    rows = con.execute(
        "SELECT word, phonetic, translation, tag, frq, exchange FROM words WHERE k = ? ORDER BY rowid",
        (k,),
    ).fetchall()
    rows.sort(key=lambda r: (0 if r[0] == r[0].lower() else 1, 0 if (r[4] or 0) > 0 else 1, r[4] or 0))
    return rows


def _dict_from_forms(con: sqlite3.Connection, form: str):
    best = None
    for lemma, types in con.execute("SELECT lemma, types FROM forms WHERE form = ? ORDER BY rowid", (form,)).fetchall():
        rows = _dict_rows(con, lemma.lower())
        if not rows:
            continue
        row = rows[0]
        frq = int(row[4] or 0)
        key = (0 if frq > 0 else 1, frq)
        if best is None or key < best[0]:
            best = (key, lemma, row, types)
    return best


def _dict_lookup(con: sqlite3.Connection, norm: str) -> dict:
    rows = _dict_rows(con, norm)
    direct = rows[0] if rows else None

    lemma_name, lemma_row, types_raw = "", None, ""
    if direct:
        exchange = _dict_exchange(direct[5])
        lemma_name = exchange.get("0", "")
        types_raw = exchange.get("1", "")

    if lemma_name:
        lemma_rows = _dict_rows(con, lemma_name.lower())
        if lemma_rows:
            lemma_row = lemma_rows[0]
        if lemma_name.lower() == norm:
            lemma_name, lemma_row = "", None
    else:
        hit = _dict_from_forms(con, norm)
        if hit and hit[1].lower() != norm:
            _, lemma_name, lemma_row, types_raw = hit

    if lemma_name and lemma_row is None:
        lemma_name = ""

    base = direct or lemma_row
    if base is None:
        return {"found": False}

    summary = _dict_summary(base)
    out = {
        "found": True,
        "w": summary["w"],
        "phonetic": summary["phonetic"],
        "zh": summary["zh"],
        "tags": summary["tags"],
        "frq": int(base[4] or 0),
    }

    types = _dict_types(types_raw) if lemma_name else []
    out["form_zh"] = "/".join(FORM_TYPES[t] for t in types) + f" of {lemma_row[0]}" if lemma_row and types else ""
    out["lemma"] = _dict_summary(lemma_row) if lemma_row else None
    return out


@lru_cache(maxsize=4096)
def _dict_cached(norm: str) -> dict:
    if not DICT_DB.exists():
        raise HTTPException(503, DICT_MISSING)
    con = sqlite3.connect(DICT_DB.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        return _dict_lookup(con, norm)
    finally:
        con.close()


def dict_lookup(w: str) -> dict:
    norm = _dict_norm(w)
    if not norm:
        return {"found": False}
    return _dict_cached(norm)


# ---------------------------------------------------------------- English-only lexicon (thread-local SQLite)
LEX_LOCK = threading.Lock()
LEX_STATE = {"building": False, "error": ""}
_LEX_LOCAL = threading.local()
_LEX_GEN = 0

CEFR = ["A1", "A2", "B1", "B2", "C1", "C2"]
FUNCTION_WORDS = set(
    """a an the be am is are was were been being do does did done have has had having i you he she it we they me him her
us them my your his its our their mine yours hers ours theirs this that these those who whom whose which what where when why how
and or but if so because as than then of to in on at by for from with about into onto over under up down out off not no yes
can could will would shall should may might must 's 't 'd 'll 're 've 'm there here all any some each every both either neither
one two three four five six seven eight nine ten first second other another such very too also just only""".split()
)


def lex_reset_caches() -> None:
    """Invalidate all thread-local lexicon DB handles and lemma caches (called after DB build)."""
    global _LEX_GEN
    with LEX_LOCK:
        _LEX_GEN += 1
    lex_lemma.cache_clear()


def lex_build_async() -> None:
    """Build lexicon.sqlite in the background (single-flight; never spawns duplicate builders)."""
    with LEX_LOCK:
        if LEX_STATE["building"] or LEX_DB.exists():
            return
        LEX_STATE["building"] = True
        LEX_STATE["error"] = ""

    def run() -> None:
        try:
            r = subprocess.run([sys.executable, str(ROOT / "tools" / "build_lexicon.py")], capture_output=True, text=True)
            err = "" if r.returncode == 0 else (r.stderr or r.stdout)[-300:]
        except Exception as e:
            err = str(e)[:300]
        with LEX_LOCK:
            LEX_STATE["building"] = False
            LEX_STATE["error"] = err
        lex_reset_caches()

    threading.Thread(target=run, daemon=True, name="echo-lex-builder").start()


def lex_con() -> sqlite3.Connection | None:
    """Thread-local read-only SQLite connection to lexicon.sqlite. Never caches None."""
    if not LEX_DB.exists():
        return None
    db_path = LEX_DB.resolve()
    gen = _LEX_GEN
    cur_con = getattr(_LEX_LOCAL, "con", None)
    cur_sig = getattr(_LEX_LOCAL, "sig", None)
    sig = (str(db_path), gen)
    if cur_con is not None and cur_sig == sig:
        return cur_con
    if cur_con is not None:
        try:
            cur_con.close()
        except Exception:
            pass
    con = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)
    _LEX_LOCAL.con = con
    _LEX_LOCAL.sig = sig
    return con


def lex_need() -> sqlite3.Connection:
    con = lex_con()
    if con is None:
        lex_build_async()
        raise HTTPException(503, "The word list is still being set up (about a minute, the first time only). Try again shortly.")
    return con


def lex_status() -> dict:
    with LEX_LOCK:
        return {"ready": LEX_DB.exists(), "building": LEX_STATE["building"], "error": LEX_STATE["error"]}


def _norm_word(w: str) -> str:
    w = (w or "").strip().lower().replace("’", "'").replace("‘", "'")
    w = re.sub(r"^[^a-z0-9]+|[^a-z0-9]+$", "", w)
    return re.sub(r"\s+", " ", w)


@lru_cache(maxsize=20000)
def _lex_lemma_cached(w: str, gen: int, db_key: str) -> str:
    con = lex_con()
    if con is None:
        return w
    r = con.execute("SELECT lemma FROM form WHERE form = ?", (w,)).fetchone()
    if r:
        return r[0]
    if con.execute("SELECT 1 FROM lex WHERE w = ?", (w,)).fetchone():
        return w
    for suf, add in (
        ("ies", "y"),
        ("ied", "y"),
        ("es", ""),
        ("s", ""),
        ("ed", ""),
        ("ed", "e"),
        ("ing", ""),
        ("ing", "e"),
        ("er", ""),
        ("est", ""),
        ("ly", ""),
    ):
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            base = w[: -len(suf)] + add
            if con.execute("SELECT 1 FROM lex WHERE w = ?", (base,)).fetchone():
                return base
            if suf in ("ed", "ing") and len(base) > 3 and base[-1] == base[-2]:  # stopped -> stop
                if con.execute("SELECT 1 FROM lex WHERE w = ?", (base[:-1],)).fetchone():
                    return base[:-1]
    return w


def lex_lemma(w: str) -> str:
    """Dictionary form of a word; never caches fallback results while lexicon.sqlite is absent."""
    w = _norm_word(w)
    if not w or not LEX_DB.exists():
        return w
    return _lex_lemma_cached(w, _LEX_GEN, str(LEX_DB))


lex_lemma.cache_clear = _lex_lemma_cached.cache_clear  # type: ignore[attr-defined]


def lex_ipa(text: str) -> str:
    con = lex_con()
    if con is None:
        return ""
    out = []
    for t in re.findall(r"[a-z']+", _norm_word(text)):
        r = con.execute("SELECT ipa FROM ipa WHERE w = ?", (t,)).fetchone()
        if not r:
            return ""
        out.append(r[0])
    return " ".join(out)


def lex_info(w: str) -> dict:
    con = lex_con()
    norm = _norm_word(w)
    lemma = lex_lemma(norm) if " " not in norm else norm
    row = con.execute("SELECT rank, cefr, def FROM lex WHERE w = ?", (lemma,)).fetchone() if con else None
    return {
        "w": norm,
        "lemma": lemma,
        "rank": row[0] if row else None,
        "cefr": row[1] if row else None,
        "def": row[2] if row else "",
        "ipa": lex_ipa(norm) or lex_ipa(lemma),
    }


def plain_word_ok(token: str, limit: int) -> bool:
    """True when a word is inside the defining vocabulary: NGSL rank <= limit, grammar word, or number."""
    t = _norm_word(token)
    if not t or t in FUNCTION_WORDS or t.isdigit():
        return True
    con = lex_con()
    lemma = lex_lemma(t)
    r = con.execute("SELECT rank, cefr FROM lex WHERE w = ?", (lemma,)).fetchone() if con else None
    if not r:
        return False
    rank, cefr = r
    return (rank is not None and rank <= limit) or (limit >= 2000 and cefr == "A1")


def _at_sentence_start(text: str, pos: int) -> bool:
    before = text[:pos].rstrip(" \t\r\n\"'([“‘")
    return not before or before[-1] in ".!?:;"


def hard_words(text: str, head: str, limit: int) -> list[str]:
    """Words in an explanation outside the defining vocabulary (headword and its family excepted)."""
    head_l = lex_lemma(_norm_word(head).split(" ")[0]) if head else ""
    stem = head_l[:5] if len(head_l) >= 4 else ""
    con = lex_con()
    bad = []
    src = text or ""
    for m in re.finditer(r"[A-Za-z][A-Za-z']*", src):
        t = m.group(0)
        tl = t.lower()
        lemma = lex_lemma(tl)
        # Skip mid-sentence proper nouns (names of people/places), but still check capitalized sentence-initial words.
        if t[0].isupper() and not _at_sentence_start(src, m.start()) and con:
            if not con.execute("SELECT 1 FROM lex WHERE w = ?", (lemma,)).fetchone():
                continue
        if head_l and (lemma == head_l or (stem and tl.startswith(stem))):
            continue
        if not plain_word_ok(tl, limit) and tl not in bad:
            bad.append(tl)
    return bad


# ---------------------------------------------------------------- AI word cards (/api/lookup)
LOOKUP_PROMPT = """Write a learner's dictionary entry for an adult learner who reads English well but is still learning to listen and speak.
Word or phrase: "{q}"
{facts}
Return JSON:
{{"word": "the headword as usually written (fix the spelling if it was misspelled; keep a phrase as a phrase)",
 "pos": "part of speech, e.g. noun, verb, adjective, phrasal verb, idiom",
 "meaning": "the one core meaning, 8 to 20 words, using only the 2,000 most common English words; do not use the word itself",
 "also": "another very common meaning in the same simple words, or an empty string",
 "picture": "one everyday scene in one sentence (8 to 20 simple words) where people naturally use this word",
 "examples": [{{"kind": "spoken", "text": "something a person would really say"}}, {{"kind": "written", "text": "a sentence from an email, a sign or an article"}}, {{"kind": "my life", "text": "a sentence about a graduate student's daily life: classes, lab work, the campus, friends, food"}}],
 "collocations": ["3 to 5 common word partners, 2 to 4 words each, containing the word"],
 "family": [{{"word": "another word in the same family (not just -s, -ed, -ing)", "pos": "its part of speech"}}],
 "synonyms": [{{"word": "a near-synonym", "diff": "how it is different, one short sentence in simple words"}}],
 "opposite": "an opposite word or short phrase, or an empty string",
 "check": {{"question": "one question that shows whether the learner really understands the meaning (not the spelling)", "options": ["three short answers"], "answer": 0, "why": "one sentence in simple words"}}}}
Give 1 or 2 synonyms and at most 4 family words. The three examples must be natural modern American English."""

SIMPLER = {
    1: (
        'Explain "{w}" again for a learner who found this explanation too hard: "{meaning}". Use only the 1,000 most common English words, '
        'sentences of at most 10 words. JSON: {{"lines": ["1 or 2 short sentences: what it means", "an everyday scene in 1 or 2 short sentences"]}}',
        1000,
    ),
    2: (
        'Show what "{w}" means ({meaning}) with a short everyday dialogue between two people, A and B, 4 lines, simple spoken English, '
        'using "{w}" naturally once or twice. Then one line that starts "So, {w} means". JSON: {{"lines": ["A: ...", "B: ...", "A: ...", "B: ...", "So, {w} means ..."]}}',
        1000,
    ),
    3: (
        'Compare "{w}" ({meaning}) with a simpler word the learner already knows. Pick the closest word from this list if one fits, '
        'otherwise a very common word: {known}. Say how they are alike and how they are different, in 2 or 3 short sentences, '
        'with one tiny example for each. JSON: {{"compare": "the word you compared with", "lines": ["...", "..."]}}',
        2000,
    ),
}


def _cache_get(key: str):
    f = LOOKUP_CACHE / (hashlib.sha256(key.encode()).hexdigest()[:32] + ".json")
    if not f.exists():
        return None, f
    try:
        data = json.loads(f.read_text("utf-8"))
        if isinstance(data, dict):
            return data, f
    except Exception:
        pass
    f.unlink(missing_ok=True)
    return None, f


async def lookup_card(q: str, sentence: str = "") -> dict:
    info = lex_info(q)
    facts = []
    if info["def"]:
        facts.append(f'A simple definition from our word list (you may improve it): "{info["def"]}"')
    if sentence:
        facts.append(f'The learner met it in this sentence; make the core meaning the one used there: "{sentence}"')
    msgs = [{"role": "user", "content": LOOKUP_PROMPT.format(q=q, facts="\n".join(facts))}]
    card = await ai_json_en(msgs, temperature=0.4)
    if not isinstance(card, dict) or not card.get("meaning"):
        raise HTTPException(502, "The word card came back empty. Try again.")
    head = str(card.get("word") or q)
    hard = hard_words(" ".join(str(card.get(k) or "") for k in ("meaning", "also", "picture")), head, 2000)
    if len(hard) > 1:
        msgs += [
            {"role": "assistant", "content": json.dumps(card, ensure_ascii=False)},
            {
                "role": "user",
                "content": "These words in meaning, also and picture are not common enough: "
                + ", ".join(hard)
                + ". Rewrite those three fields with more common words. Return the whole JSON again.",
            },
        ]
        again = await ai_json_en(msgs, temperature=0.3)
        if isinstance(again, dict) and again.get("meaning"):
            card = again
            head = str(card.get("word") or q)
    head_info = lex_info(head)
    card["ipa"] = head_info["ipa"] or info["ipa"]
    card["cefr"] = head_info["cefr"] or info["cefr"]
    card["rank"] = head_info["rank"] or info["rank"]
    card["lemma"] = lex_lemma(head) if " " not in head.strip() else _norm_word(head)
    return card


async def lookup_word(body: dict, before_call=None) -> dict:
    q = re.sub(r"\s+", " ", str(body.get("q") or "")).strip()[:60]
    if not q or not re.search(r"[A-Za-z]", q):
        raise HTTPException(400, "Type an English word or phrase.")
    if has_cjk(q):
        raise HTTPException(400, "Type the English word or phrase. To find a word you don't know yet, describe it in simple English.")
    lex_need()
    mode = str(body.get("mode") or "card")
    sentence = str(body.get("sentence") or "").strip()[:300]

    if mode == "card":
        hit, f = _cache_get("card\n" + _norm_word(q))
        if hit and hit.get("meaning"):
            return hit
        if before_call is not None:
            before_call()
        card = await lookup_card(q, "")
        atomic_write_text(f, json.dumps(card, ensure_ascii=False))
        return card

    if mode == "here":
        hit, f = _cache_get("here\n" + _norm_word(q) + "\n" + sentence)
        if hit and hit.get("here"):
            return hit
        if before_call is not None:
            before_call()
        out = await ai_json_en(
            [
                {
                    "role": "user",
                    "content": f'What does "{q}" mean in this sentence: "{sentence}"? '
                    'JSON: {"here": "its meaning here, at most 15 simple words", "note": "if the word is used wrongly or unnaturally in the sentence, '
                    'one short sentence saying so and a better way; otherwise an empty string"}',
                }
            ],
            temperature=0.3,
        )
        if not isinstance(out, dict) or not out.get("here"):
            raise HTTPException(502, "The word explanation came back empty. Try again.")
        atomic_write_text(f, json.dumps(out, ensure_ascii=False))
        return out

    if mode == "simpler":
        step = parse_int(body.get("step"), default=1, lo=1, hi=3)
        meaning = str(body.get("meaning") or "")[:200]
        known_raw = body.get("known")
        known = [str(k) for k in (known_raw if isinstance(known_raw, list) else [])][:40]
        tpl, limit = SIMPLER[step]
        hit, f = _cache_get(f"simpler{step}\n{_norm_word(q)}\n" + (",".join(known) if step == 3 else ""))
        if hit and isinstance(hit.get("lines"), list):
            return hit
        if before_call is not None:
            before_call()
        msgs = [{"role": "user", "content": tpl.format(w=q, meaning=meaning, known=", ".join(known) or "(none yet)")}]
        out = await ai_json_en(msgs, temperature=0.5)
        if not isinstance(out, dict) or not isinstance(out.get("lines"), list):
            raise HTTPException(502, "The simpler explanation came back in the wrong format. Try again.")
        hard = hard_words(" ".join(map(str, out.get("lines") or [])), q, limit)
        if len(hard) > 1:
            msgs += [
                {"role": "assistant", "content": json.dumps(out, ensure_ascii=False)},
                {"role": "user", "content": "Still too hard: " + ", ".join(hard) + ". Use more common words. Same JSON shape."},
            ]
            again = await ai_json_en(msgs, temperature=0.3)
            if isinstance(again, dict) and isinstance(again.get("lines"), list):
                out = again
        atomic_write_text(f, json.dumps(out, ensure_ascii=False))
        return out

    if mode == "more":
        n = parse_int(body.get("n"), default=1, lo=1, hi=50)
        have_raw = body.get("have")
        have = [str(x) for x in (have_raw if isinstance(have_raw, list) else [])][:12]
        hit, f = _cache_get(f"more{n}\n{_norm_word(q)}")
        if hit and isinstance(hit.get("examples"), list):
            return hit
        if before_call is not None:
            before_call()
        out = await ai_json_en(
            [
                {
                    "role": "user",
                    "content": f'Write 3 more natural example sentences with "{q}" in new everyday situations '
                    "(home, work, shopping, travel, friends). Not like these: "
                    + json.dumps(have, ensure_ascii=False)
                    + ' JSON: {"examples": ["...", "...", "..."]}',
                }
            ],
            temperature=0.8,
        )
        if not isinstance(out, dict) or not isinstance(out.get("examples"), list):
            raise HTTPException(502, "Could not generate more examples. Try again.")
        atomic_write_text(f, json.dumps(out, ensure_ascii=False))
        return out

    raise HTTPException(400, "Unknown mode.")


def words_info(body: dict) -> dict:
    lex_need()
    raw = body.get("words")
    words = [str(w) for w in (raw if isinstance(raw, list) else [])][:400]
    return {"info": {w: lex_info(w) for w in words}}


def words_pick(body: dict) -> dict:
    con = lex_need()
    exc_raw = body.get("exclude")
    exclude = {_norm_word(w) for w in (exc_raw if isinstance(exc_raw, list) else [])}
    exclude |= {lex_lemma(w) for w in list(exclude)}
    n = parse_int(body.get("n"), default=5, lo=1, hi=30)
    out: list[str] = []

    def take(rows) -> None:
        for (w,) in rows:
            if len(out) >= n:
                return
            if w in exclude or w in FUNCTION_WORDS or len(w) < 3 or not re.fullmatch(r"[a-z][a-z'-]*", w):
                continue
            out.append(w)
            exclude.add(w)

    if body.get("list") == "basic1000":
        take(con.execute("SELECT w FROM lex WHERE rank <= 1000 ORDER BY rank").fetchall())
    else:
        lvl = str(body.get("level") or "B1").upper()
        start = CEFR.index(lvl) if lvl in CEFR else 2
        for L in CEFR[start:]:
            take(con.execute("SELECT w FROM lex WHERE cefr = ? ORDER BY rank IS NULL, rank, w", (L,)).fetchall())
            if len(out) >= n:
                break
    return {"words": out}
