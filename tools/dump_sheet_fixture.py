"""Dump the Workouts sheet as a Graph-like usedRange fixture.

Mimics GET /workbook/worksheets/Workouts/usedRange(valuesOnly=true):
datetimes come back as Excel serial numbers, None as null.
Usage: python tools/dump_sheet_fixture.py [Gym.xlsx] [.tmp/sheet-fixture.json]
"""
import datetime
import json
import sys
from pathlib import Path

import openpyxl
import openpyxl.utils as utils

src = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("Gym.xlsx")
out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(".tmp/sheet-fixture.json")

EPOCH = datetime.date(1899, 12, 30)

wb = openpyxl.load_workbook(src, data_only=True)
ws = wb["Workouts"]

values = []
for r in range(1, ws.max_row + 1):
    row = []
    for c in range(1, ws.max_column + 1):
        v = ws.cell(row=r, column=c).value
        if v is None:
            row.append(None)
        elif isinstance(v, datetime.datetime):
            row.append((v.date() - EPOCH).days)  # Excel serial, as Graph returns
        elif isinstance(v, (int, float)):
            row.append(v)
        else:
            row.append(str(v))
    values.append(row)

out.parent.mkdir(parents=True, exist_ok=True)
addr = f"Workouts!A1:{utils.get_column_letter(ws.max_column)}{ws.max_row}"
out.write_text(json.dumps({"address": addr, "values": values}))
print(f"wrote {out}: {len(values)} rows x {len(values[0])} cols, address {addr}")
