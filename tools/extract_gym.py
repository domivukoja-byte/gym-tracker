"""Extract Gym.xlsx into a JSON seed for the Gym Tracker app.

Usage: python tools/extract_gym.py [path/to/Gym.xlsx] [out.json]
Produces: data/seed.json
  {
    "exercises": [{id,name,group,formula,warmup_slots,working_sets,order}],
    "templates": [{id,name,items:[{exercise_id,target_sets}]}],
    "sessions":  [{date, items:[{exercise_id, sets:[{warmup,reps,weight}]}]}]
  }
"""
import json
import sys
import datetime
from pathlib import Path

import openpyxl

# e1RM formula keys matching src/lib/e1rm.ts — taken from the "1RM calc" sheet.
FORMULA_BY_EXERCISE = {
    "Bench": "exponential055",
    "Dips": "exponential055",
    "Pullups": "exponential055",
    "Squat": "mayhew075",
    "Romanian deadlift": "epley",
}


def slug(name: str) -> str:
    out = []
    for ch in name.lower():
        out.append("-" if ch in " ()/" else ch)
    s = "".join(out)
    while "--" in s:
        s = s.replace("--", "-")
    return s.strip("-")


def row_map(ws, row):
    """Map every column of a header row to its (merged or single) value."""
    m = {}
    for rng in ws.merged_cells.ranges:
        if rng.min_row <= row <= rng.max_row:
            v = ws.cell(row=rng.min_row, column=rng.min_col).value
            for c in range(rng.min_col, rng.max_col + 1):
                m[c] = v
    for c in range(1, ws.max_column + 1):
        if c not in m:
            v = ws.cell(row=row, column=c).value
            if v is not None and str(v).strip():
                m[c] = v
    return m


def main():
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("Gym.xlsx")
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("data/seed.json")
    wb = openpyxl.load_workbook(src, data_only=True)
    ws = wb["Workouts"]

    group_map, exercise_map = row_map(ws, 1), row_map(ws, 2)

    # Row 3: each merged 2-col range is one set slot (reps=left, weight=right).
    slots: dict[str, list[tuple[str, int, int]]] = {}
    for rng in ws.merged_cells.ranges:
        if rng.min_row <= 3 <= rng.max_row and rng.max_col - rng.min_col == 1:
            label = ws.cell(row=3, column=rng.min_col).value
            ex = exercise_map.get(rng.min_col)
            if ex and label:
                slots.setdefault(ex, []).append((label, rng.min_col, rng.max_col))
    for ex in slots:
        slots[ex].sort(key=lambda t: t[1])

    # Exercises in sheet order, with group/slots metadata.
    exercises, seen = [], set()
    for c in sorted(exercise_map):
        ex = exercise_map[c]
        if ex in seen or ex not in slots:
            continue
        seen.add(ex)
        sl = slots[ex]
        warmups = sum(1 for lab, _, _ in sl if lab == "Warm up")
        working = sum(1 for lab, _, _ in sl if lab != "Warm up")
        exercises.append(
            {
                "id": slug(ex),
                "name": ex,
                "group": group_map.get(sl[0][1], "PUSH"),
                "formula": FORMULA_BY_EXERCISE.get(ex, "brzycki"),
                "warmup_slots": warmups,
                "working_sets": working,
                "order": len(exercises),
            }
        )

    # Sessions: any row with at least one logged set.
    sessions = []
    for r in range(4, ws.max_row + 1):
        d = ws.cell(row=r, column=1).value
        if not isinstance(d, datetime.datetime):
            continue
        items = []
        for ex in exercises:
            sets = []
            for lab, c1, c2 in slots[ex["name"]]:
                reps = ws.cell(row=r, column=c1).value
                wt = ws.cell(row=r, column=c2).value
                if reps is None and wt is None:
                    continue
                sets.append(
                    {
                        "warmup": lab == "Warm up",
                        "reps": int(reps) if reps is not None else None,
                        "weight": float(wt) if wt is not None else None,
                    }
                )
            if sets:
                items.append({"exercise_id": ex["id"], "sets": sets})
        if items:
            sessions.append({"date": d.strftime("%Y-%m-%d"), "items": items})

    # Day templates inferred from the logged history: exercises that appeared
    # in >=60% of that day-type become the default template.
    def day_type(sess):
        groups = {
            i["exercise_id"]: next(e["group"] for e in exercises if e["id"] == i["exercise_id"])
            for i in sess["items"]
        }
        return "PUSH" if "PUSH" in groups.values() else "PULL"

    from collections import Counter, defaultdict

    appeared = defaultdict(Counter)
    totals = Counter()
    for s in sessions:
        t = day_type(s)
        totals[t] += 1
        for i in s["items"]:
            appeared[t][i["exercise_id"]] += 1

    templates = []
    for t, key in (("Push day", "PUSH"), ("Pull day", "PULL")):
        items = [
            {"exercise_id": ex_id, "target_sets": next(e["working_sets"] for e in exercises if e["id"] == ex_id)}
            for ex_id, n in appeared[key].most_common()
            if n >= max(2, round(totals[key] * 0.6))
        ]
        # keep the sheet's exercise order
        order = {e["id"]: e["order"] for e in exercises}
        items.sort(key=lambda i: order[i["exercise_id"]])
        templates.append({"id": key.lower() + "-day", "name": t, "items": items})

    # Legs template: all LEGS-group exercises in sheet order.
    leg_items = [
        {"exercise_id": e["id"], "target_sets": e["working_sets"]}
        for e in exercises
        if e["group"] == "LEGS"
    ]
    templates.append({"id": "legs-day", "name": "Legs day", "items": leg_items})

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"exercises": exercises, "templates": templates, "sessions": sessions}, indent=1))
    print(f"wrote {out}: {len(exercises)} exercises, {len(templates)} templates, {len(sessions)} sessions")


if __name__ == "__main__":
    main()
