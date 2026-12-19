"""Compare candidate tags: python tags.py CMP_DIR LEVEL TAG [TAG ...] (median over sites; bands log10 difference to
truth (also lap_skew, across_share), others ratio; 'steep' rows: the sites whose truth median slope is over 0.25)."""
import glob, json, sys
import numpy as np
d, L, tags = sys.argv[1], sys.argv[2], sys.argv[3:]
data = {t: {p.split('/')[-1].split('-')[0]: json.load(open(p)) for p in glob.glob(f"{d}/*-{L}-{t}.json")} for t in tags}
sites = sorted(set.intersection(*[set(v) for v in data.values()]))
steep = [s for s in sites if data[tags[0]][s]["truth"]["slope_p50"] > 0.25]
keys = [k for k in data[tags[0]][sites[0]]["truth"] if k not in ("cells", "dx_m", "pits_per_km2", "pit_area_share", "relief_std_m")]
print(f"{L}: {len(sites)} sites ({len(steep)} steep)")
print(f"{'metric':16s}" + "".join(f"{t:>10s}" for t in tags) + "".join(f"{t + '/st':>10s}" for t in tags))
for k in keys:
    def med(t, ss):
        v = np.array([data[t][s]["game"][k] for s in ss]); tr = np.array([data[t][s]["truth"][k] for s in ss])
        return np.median(v - tr) if k.startswith("band_") or k in ("lap_skew", "across_share", "axis_share") else np.median(v / np.where(np.abs(tr) > 1e-9, tr, np.nan))
    print(f"{k:16s}" + "".join(f"{med(t, sites):10.3f}" for t in tags) + "".join(f"{med(t, steep):10.3f}" for t in tags))
