#!/usr/bin/env python3
"""Check recommendations/places.json before publishing. No dependencies.

    python3 recommendations/check.py

Same rules as the page (recs.js), which silently skips bad entries: this tells you which and why.
"""
import json
import re
import sys
from pathlib import Path

PR = (17.8, 18.6, -67.4, -65.1)   # lat min/max, lng min/max: Puerto Rico incl. Vieques and Culebra

data = json.loads((Path(__file__).parent / "places.json").read_text(encoding="utf-8"))
regions = {r["id"] for r in data.get("regions", [])}
cats = {c["id"] for c in data.get("categories", [])}
problems, shown, drafts, ids = [], 0, 0, set()
for i, p in enumerate(data.get("places", [])):
    pid = p.get("id", f"#{i}")
    errs = []
    if not re.fullmatch(r"[a-z0-9-]{1,60}", str(p.get("id", ""))):
        errs.append("id must be lowercase letters, digits and dashes")
    if pid in ids:
        errs.append("duplicate id")
    ids.add(pid)
    if p.get("region") not in regions:
        errs.append(f"region must be one of {sorted(regions)}")
    if p.get("category") not in cats:
        errs.append(f"category must be one of {sorted(cats)}")
    if not (isinstance(p.get("name"), str) and 0 < len(p["name"].strip()) <= 80):
        errs.append("name (1-80 characters)")
    if not (isinstance(p.get("description"), str) and 0 < len(p["description"].strip()) <= 400):
        errs.append("description (1-400 characters)")
    lat, lng = p.get("lat"), p.get("lng")
    if p.get("enabled") is True:
        if not (isinstance(lat, (int, float)) and isinstance(lng, (int, float))
                and PR[0] <= lat <= PR[1] and PR[2] <= lng <= PR[3]):
            errs.append("lat/lng must be numbers inside Puerto Rico (lat about 18.4, lng about -66.0)")
    if p.get("website") is not None and not re.fullmatch(r"https://[^\s\"<>]+", str(p["website"])):
        errs.append("website must start with https://")
    if errs:
        problems.append(f"{pid}: " + "; ".join(errs))
    elif p.get("enabled") is True:
        shown += 1
    else:
        drafts += 1

for line in problems:
    print("PROBLEM", line)
print(f"{shown} shown, {drafts} drafts (enabled: false), {len(problems)} with problems")
sys.exit(1 if problems else 0)
