"""Build data/dict/lexicon.sqlite: the English-only word data behind Look Up, the daily words and dictation.

Usage: .venv/bin/python tools/build_lexicon.py   (app.py also runs it in the background when the file is missing)

Sources
- tools/wordlists/ngsl-1.2.csv (in the repo): NGSL 1.2 rank, word forms and easy-English definitions,
  Browne, C., Culligan, B. & Phillips, J., CC BY-SA 4.0, newgeneralservicelist.com
- CMUdict (downloaded): American pronunciations, BSD licence, github.com/cmusphinx/cmudict
- CEFR-J Vocabulary Profile 1.5 (downloaded, free to use with citation, Tono Laboratory, TUFS) and
  Octanove Vocabulary Profile C1/C2 1.0 (downloaded, CC BY-SA 4.0), github.com/openlanguageprofiles/olp-en-cefrj

Tables
- lex(w, rank, cefr, def): one row per headword. rank = NGSL rank (NULL outside the NGSL); cefr = A1..C2 (lowest level listed).
- form(form, lemma): every inflected form -> headword (NGSL forms, plus the headword itself).
- ipa(w, ipa): General American IPA with stress marks, converted from CMUdict.
"""
from __future__ import annotations

import csv
import re
import sqlite3
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "data" / "dict" / "src"
DB = ROOT / "data" / "dict" / "lexicon.sqlite"
NGSL = ROOT / "tools" / "wordlists" / "ngsl-1.2.csv"
DOWNLOADS = {
    "cmudict.dict": "https://raw.githubusercontent.com/cmusphinx/cmudict/master/cmudict.dict",
    "cefrj.csv": "https://raw.githubusercontent.com/openlanguageprofiles/olp-en-cefrj/master/cefrj-vocabulary-profile-1.5.csv",
    "octanove.csv": "https://raw.githubusercontent.com/openlanguageprofiles/olp-en-cefrj/master/octanove-vocabulary-profile-c1c2-1.0.csv",
}
LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2"]

VOWELS = {"AA": "ɑ", "AE": "æ", "AH": "ʌ", "AO": "ɔ", "AW": "aʊ", "AY": "aɪ", "EH": "ɛ", "ER": "ɝ", "EY": "eɪ",
          "IH": "ɪ", "IY": "i", "OW": "oʊ", "OY": "ɔɪ", "UH": "ʊ", "UW": "u"}
CONS = {"B": "b", "CH": "tʃ", "D": "d", "DH": "ð", "F": "f", "G": "ɡ", "HH": "h", "JH": "dʒ", "K": "k", "L": "l",
        "M": "m", "N": "n", "NG": "ŋ", "P": "p", "R": "r", "S": "s", "SH": "ʃ", "T": "t", "TH": "θ", "V": "v",
        "W": "w", "Y": "j", "Z": "z", "ZH": "ʒ"}
# Consonant clusters that can start an English syllable; the stress mark goes before the longest one.
ONSETS = {tuple(x.split()) for x in """
P R|P L|B R|B L|T R|D R|K R|K L|G R|G L|F R|F L|TH R|SH R|S P|S T|S K|S M|S N|S L|S W|S F|P Y|B Y|K Y|F Y|M Y|H Y|V Y|K W|T W|D W|G W|S P R|S T R|S K R|S P L|S K W|S K Y|S P Y
""".replace("|", "\n").split("\n") if x.strip()}


def download() -> None:
    SRC.mkdir(parents=True, exist_ok=True)
    for name, url in DOWNLOADS.items():
        dst = SRC / name
        if dst.exists() and dst.stat().st_size > 1000:
            continue
        print("download", url, flush=True)
        part = dst.with_suffix(".part")
        with urllib.request.urlopen(url, timeout=120) as r, open(part, "wb") as f:
            f.write(r.read())
        part.replace(dst)


def to_ipa(phones: list[str]) -> str:
    """ARPAbet with stress digits -> IPA with ˈ / ˌ before the stressed syllable's onset."""
    segs: list[tuple[str, str, int | None]] = []  # (arpabet, ipa, stress or None for consonants)
    for p in phones:
        m = re.match(r"([A-Z]+)(\d)?$", p)
        if not m:
            continue
        base, st = m.group(1), m.group(2)
        if base in VOWELS:
            s = int(st or 0)
            sym = VOWELS[base]
            if base == "AH" and s == 0:
                sym = "ə"
            elif base == "ER" and s == 0:
                sym = "ɚ"
            segs.append((base, sym, s))
        elif base in CONS:
            segs.append((base, CONS[base], None))
    out = [s[1] for s in segs]
    marks: dict[int, str] = {}
    nvow = sum(1 for s in segs if s[2] is not None)
    for i, (_, _, s) in enumerate(segs):
        if s not in (1, 2) or nvow < 2:
            continue
        j = i  # walk back over consonants that can begin this syllable
        while j > 0 and segs[j - 1][2] is None:
            cluster = tuple(x[0] for x in segs[j - 1:i])
            if len(cluster) == 1 or cluster in ONSETS:
                j -= 1
            else:
                break
        marks[j] = "ˈ" if s == 1 else "ˌ"
    return "".join(marks.get(i, "") + sym for i, sym in enumerate(out))


def lowest(a: str | None, b: str) -> str:
    return b if a is None or LEVELS.index(b) < LEVELS.index(a) else a


def main() -> None:
    download()
    lex: dict[str, dict] = {}
    forms: dict[str, str] = {}
    with open(NGSL, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            w = row["lemma"].strip().lower()
            lex[w] = {"rank": int(row["rank"]) if row["rank"] else None, "cefr": None, "def": row["definition"].strip()}
            for x in [w] + row["forms"].split():
                if len(x) > 1 or x in ("a", "i"):
                    forms.setdefault(x, w)
    for name in ("cefrj.csv", "octanove.csv"):
        with open(SRC / name, newline="", encoding="utf-8") as f:
            for row in csv.DictReader(f):
                lvl = (row.get("CEFR") or "").strip().upper()
                if lvl not in LEVELS:
                    continue
                for w in (row.get("headword") or "").split("/"):
                    w = w.strip().lower()
                    if not w or " " in w and len(w) > 30:
                        continue
                    e = lex.setdefault(w, {"rank": None, "cefr": None, "def": ""})
                    e["cefr"] = lowest(e["cefr"], lvl)
                    forms.setdefault(w, w)
    ipa: dict[str, str] = {}
    with open(SRC / "cmudict.dict", encoding="utf-8", errors="replace") as f:
        for line in f:
            parts = line.split("#")[0].split()
            if len(parts) < 2:
                continue
            w = parts[0].lower()
            if "(" in w:  # alternative pronunciations: keep the first
                continue
            ipa[w] = to_ipa(parts[1:])

    tmp = DB.with_suffix(".tmp")
    tmp.unlink(missing_ok=True)
    con = sqlite3.connect(tmp)
    con.execute("CREATE TABLE lex (w TEXT PRIMARY KEY, rank INTEGER, cefr TEXT, def TEXT)")
    con.execute("CREATE TABLE form (form TEXT PRIMARY KEY, lemma TEXT)")
    con.execute("CREATE TABLE ipa (w TEXT PRIMARY KEY, ipa TEXT)")
    con.executemany("INSERT INTO lex VALUES (?,?,?,?)", [(w, e["rank"], e["cefr"], e["def"]) for w, e in lex.items()])
    con.executemany("INSERT INTO form VALUES (?,?)", forms.items())
    con.executemany("INSERT INTO ipa VALUES (?,?)", ipa.items())
    con.execute("CREATE INDEX lex_rank ON lex(rank)")
    con.execute("CREATE INDEX lex_cefr ON lex(cefr)")
    con.commit()
    con.close()
    tmp.replace(DB)
    print(f"lexicon: {len(lex)} words, {len(forms)} forms, {len(ipa)} pronunciations -> {DB}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001 - shown to whoever runs it
        sys.exit(f"lexicon build failed: {e}")
