"""Audit the spawn gate: leave-one-out on the real crops, and every scored candidate.

Uses the same metric keys and min/max range rule as tools/valley-lab/oracle/spawn_scores.py
(reference_ranges). Paths are the ones Codex used on 2026-11-29.

    python3 docs/erosion_review/scripts/gate_audit.py [/private/tmp/spherecraft-spawn]
"""
import glob
import json
import os
import sys

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/private/tmp/spherecraft-spawn"
CROPS = ("beni", "madre", "huallaga")
TERRAIN = ("under5", "over35", "hypsometricIntegral", "massifDrainageDensity", "frontValleysPerKm",
           "hackExponent", "junctionAngleMedian", "gridDirectionShare")
PLANFORM = ("sinuosity", "wavelengthOverWidth", "wavelengthCV", "amplitudeCV", "skewMedian", "skewAbsMedian")
LOW = ("wavelengthOverWidth", "amplitudeOverWidth", "wavelengthCV", "amplitudeCV", "skewMedian", "skewAbsMedian")


def flat(r):
    t, p = r.get("terrain", {}), r.get("planform", {})
    out = {f"t.{k}": t.get(k) for k in TERRAIN}
    out.update({f"p.{k}": p.get(k) for k in PLANFORM})
    out["ridgeSinuosity"] = (t.get("ridgeSinuosity") or {}).get("median")
    for c, v in (t.get("valleyWidthsByLocalCatchmentKm2") or {}).items():
        out[f"w.{c}"] = v["medianM"] if v.get("count", 0) >= 20 else None
    low = p.get("lowGradient") or {}
    out.update({f"lg.{k}": low.get(k) for k in LOW})
    return out


def check(value, references):
    observed = [r for r in references if r is not None]
    if value is None or not observed:
        return None
    return min(observed) <= value <= max(observed)


refs = json.load(open(os.path.join(ROOT, "spawn-graded-references", "metrics.json")))["series"]
real = {name: flat(refs[name]) for name in CROPS}

print("Leave-one-out: each real crop against the range of the other two")
for held in CROPS:
    others = [real[n] for n in CROPS if n != held]
    results = {k: check(v, [o.get(k) for o in others]) for k, v in real[held].items()}
    tested = [k for k, ok in results.items() if ok is not None]
    passed = [k for k in tested if results[k]]
    print(f"  {held:9s} passes {len(passed):2d}/{len(tested):2d}")

print("\nScored candidates against the range of all three crops")
rows = []
for path in glob.glob(os.path.join(ROOT, "*-scores.json")):
    try:
        data = json.load(open(path))
    except (OSError, ValueError):
        continue
    for name, candidate in data.items():
        if not isinstance(candidate, dict) or "terrain" not in candidate:
            continue
        results = {k: check(v, [real[n].get(k) for n in CROPS]) for k, v in flat(candidate).items()}
        tested = [k for k, ok in results.items() if ok is not None]
        fails = [k for k in tested if not results[k]]
        rows.append((os.path.getmtime(path), name, len(tested) - len(fails), len(tested), fails))
rows.sort()
for _, name, passed, tested, fails in rows:
    print(f"  {name[:44]:44s} {passed:2d}/{tested:2d}  fails: {', '.join(fails)}")
print(f"\n{len(rows)} candidates")
