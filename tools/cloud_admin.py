"""CLI helper for administering Echo Cloud (redeem codes, orders, Pro grants, stats).

Examples (on the server):
  ECHO_DATA_DIR=/opt/echo/data /opt/echo/.venv/bin/python tools/cloud_admin.py stats
  ECHO_DATA_DIR=/opt/echo/data /opt/echo/.venv/bin/python tools/cloud_admin.py create-code --sku pro_monthly --uses 10 --note "Hackathon judges"
  ECHO_DATA_DIR=/opt/echo/data /opt/echo/.venv/bin/python tools/cloud_admin.py fulfill-order ord_...
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend import accounts  # noqa: E402


def main() -> None:
    p = argparse.ArgumentParser(description="Echo Cloud admin utility")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("stats", help="Show user, usage, cost, and order summary")

    cc = sub.add_parser("create-code", help="Generate a Pro or Practice Credits redeem code")
    cc.add_argument("--sku", choices=accounts.PURCHASABLE_SKUS, default="pro_monthly")
    cc.add_argument("--uses", type=int, default=1)
    cc.add_argument("--code", default=None)
    cc.add_argument("--note", default="")

    fo = sub.add_parser("fulfill-order", help="Mark a pending order paid and grant its plan")
    fo.add_argument("order_id")
    fo.add_argument("--trade-no", default="manual")

    args = p.parse_args()
    accounts.init_cloud_db()

    if args.cmd == "stats":
        print(json.dumps(accounts.admin_stats(), ensure_ascii=False, indent=2))
    elif args.cmd == "create-code":
        print(json.dumps(accounts.create_redeem_code(args.sku, max_uses=args.uses, note=args.note, code=args.code), ensure_ascii=False, indent=2))
    elif args.cmd == "fulfill-order":
        print(json.dumps(accounts.fulfill_order(args.order_id, external_trade_no=args.trade_no), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
