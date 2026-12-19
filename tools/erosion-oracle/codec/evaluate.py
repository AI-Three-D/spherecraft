"""Decoded ground against the oracle's L2 on held-out windows: error and terrain statistics (hierarchy/terrain_stats.py),
per window and per landform; today's runtime ground (a bake of the game, bakeGround.mjs) beside it where one exists.

  python evaluate.py ROOT[,ROOT2] OUT.json VARIANT=PRED_DIR [VARIANT=PRED_DIR ...]   (env BAKES=dir of NAME-L2-TAG bakes)

PRED_DIR holds NAME.npy (decoded res, metres, on the window's core) for the windows evaluated. Statistics compared:
slope p10/p50/p90 (ratio), band log10 power differences (100-200, 200-400, 400-800 m), lap_skew and across_share
(difference), channel_km_km2 (ratio)."""
import json, os, sys
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "../hierarchy"))
import data as Dt
import terrain_stats as TS

KEYS = ["slope_p10", "slope_p50", "slope_p90", "band_101-201m", "band_201-402m", "band_402-804m", "lap_skew",
        "across_share", "channel_km_km2", "flat_share"]


def compare(st, tr):
    out = {}
    for k in KEYS:
        if k not in st:
            continue
        if k.startswith("band_") or k in ("lap_skew", "across_share", "flat_share"):
            out[k] = st[k] - tr[k]
        else:
            out[k] = st[k] / tr[k] if abs(tr[k]) > 1e-9 else float("nan")
    return out


def err(e, land=None):
    """e: error grid (2-D) or values. With land: also the slope error (m/m) from the grid's gradient, rms and p99."""
    if land is None:
        a = np.abs(e)
        return dict(rms=float(np.sqrt((a ** 2).mean())), p99=float(np.percentile(a, 99)), max=float(a.max()))
    a = np.abs(e[land])
    gy, gx = np.gradient(e, Dt.CELL_M)
    g = np.hypot(gx, gy)[land]
    return dict(rms=float(np.sqrt((a ** 2).mean())), p99=float(np.percentile(a, 99)), max=float(a.max()),
                slope_rms=float(np.sqrt((g ** 2).mean())), slope_p99=float(np.percentile(g, 99)))


if __name__ == "__main__":
    roots, out = sys.argv[1].split(","), sys.argv[2]
    variants = dict(a.split("=", 1) for a in sys.argv[3:])
    lf = np.load(f"{Dt.DATA}/codec-2026-12-19/landform.npy")
    names = json.load(open(f"{Dt.DATA}/codec-2026-12-19/landform.json"))["names"]
    bakes = os.environ.get("BAKES")
    site_of = {}
    for l in open(f"{Dt.DATA}/hierarchy-2026-12-19/sites.txt"):
        p = l.split()
        site_of[p[1]] = p[0]
    rows = []
    for r in roots:
        for d in Dt.windows(r):
            w = Dt.load_window(d, lf)
            preds = {k: f"{v}/{w['name']}.npy" for k, v in variants.items() if os.path.exists(f"{v}/{w['name']}.npy")}
            if not preds:
                continue
            land = w["land"]
            truth = w["base"] + w["res"]
            dom = names[int(np.bincount(w["cls"][land], minlength=len(names)).argmax())]
            tr = TS.stats(truth, Dt.CELL_M)
            row = dict(name=w["name"], dom=dom, land=float(land.mean()), res_std=float(w["res"][land].std()), v={})
            for k, p in preds.items():
                dec = w["base"] + np.load(p)
                row["v"][k] = dict(err=err(dec - truth, land), stats=compare(TS.stats(dec, Dt.CELL_M), tr))
            row["v"]["L1-only"] = dict(err=err(w["base"] - truth, land), stats=compare(TS.stats(w["base"], Dt.CELL_M), tr))
            g = site_of.get(w["name"])
            for tag in ("s06", "nomeso"):
                bp = f"{bakes}/{g}-L2-{tag}/ground.f32" if bakes and g else None
                if bp and os.path.exists(bp):
                    n = truth.shape[0]
                    gr = np.fromfile(bp, np.float32).reshape(n + 1, n + 1)[:n, :n]
                    row["v"][f"today-{tag}"] = dict(err=err(gr - truth, land), stats=compare(TS.stats(gr, Dt.CELL_M), tr))
            rows.append(row)
            print(w["name"], dom, {k: round(v["err"]["rms"], 2) for k, v in row["v"].items()}, flush=True)
    # summary: medians per variant, overall and per landform
    summ = {}
    for k in sorted({k for r in rows for k in r["v"]}):
        for grp in ["all"] + sorted({r["dom"] for r in rows}):
            rs = [r for r in rows if k in r["v"] and (grp == "all" or r["dom"] == grp)]
            if not rs:
                continue
            s = {m: float(np.median([r["v"][k]["err"][m] for r in rs])) for m in ("rms", "p99", "max", "slope_rms", "slope_p99")}
            for m in KEYS:
                vals = [r["v"][k]["stats"].get(m) for r in rs if m in r["v"][k]["stats"]]
                if vals:
                    s[m] = float(np.nanmedian(vals))
            s["n"] = len(rs)
            summ.setdefault(k, {})[grp] = s
    json.dump(dict(rows=rows, summary=summ), open(out, "w"), indent=1)
    for k, g in summ.items():
        a = g["all"]
        print(f"{k:14s} n={a['n']:3d} rms {a['rms']:6.2f} p99 {a['p99']:6.2f} max {a['max']:6.1f} "
              f"b100 {a.get('band_101-201m', 0):+.2f} b200 {a.get('band_201-402m', 0):+.2f} slope50 {a.get('slope_p50', 0):.2f} "
              f"skew {a.get('lap_skew', 0):+.2f} chan {a.get('channel_km_km2', 0):.2f} dslope {a['slope_rms']:.4f}/{a['slope_p99']:.4f}")
