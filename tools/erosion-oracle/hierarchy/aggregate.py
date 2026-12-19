"""Aggregate compare_site.py JSONs: per metric, the median over sites of (candidate - truth) for logs and bands, and
of the ratio candidate / truth otherwise; plus per-site lines for a few metrics.

    python aggregate.py CMP1.json CMP2.json ...
"""
import json, sys
import numpy as np

rows = [json.load(open(p)) for p in sys.argv[1:]]
keys = [k for k in rows[0]["truth"] if k not in ("cells", "dx_m")]
print(f"{len(rows)} sites")
print(f"{'metric':16s}{'truth med':>11s}{'target':>11s}{'game':>11s}   (bands: log10 difference; else ratio; medians)")
for k in keys:
    t = np.array([r["truth"][k] for r in rows])
    def rel(w):
        v = np.array([r[w][k] for r in rows])
        if k.startswith("band_"):
            return np.median(v - t)
        ok = np.abs(t) > 1e-9
        return np.median(v[ok] / t[ok]) if ok.any() else float("nan")
    print(f"{k:16s}{np.median(t):11.4f}{rel('target'):11.3f}{rel('game'):11.3f}")
print("per site: pits/km2 truth, game | band_101-201 truth, game | flat truth, game")
for r in rows:
    print("  %-50s %.2f %.2f | %.2f %.2f | %.3f %.3f" % (r["site"][-48:], r["truth"]["pits_per_km2"], r["game"]["pits_per_km2"],
          r["truth"].get("band_101-201m", 0), r["game"].get("band_101-201m", 0), r["truth"]["flat_share"], r["game"]["flat_share"]))
