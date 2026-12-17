"""Two lab scenarios side by side: the numbers of run_lab.py's metrics.json, as Markdown tables.

  python lab_compare.py NAME REF [--out FILE]

Rows: the L0 globe (lakes, ice, erosion, terrain character), the windows pooled (lakes made and kept, origins,
rivers by type, valley shape), and the terrain-character guard per class of window (the owner's rule: keep t18's
look, judged by statistics; the guard band is REF +- GUARD_REL).
"""
from __future__ import annotations

import argparse
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.abspath(os.path.join(HERE, "../../../spherecraft-erosion-data/oracle"))
GUARD_REL = 0.15
GUARD_KEYS = ("relief_p10", "relief_p50", "relief_p90", "slope_p50", "slope_p90", "mean_h_land")
RIVER_TYPES = ("steep", "canyon", "braided", "meandering", "transitional")


def load(name):
    return json.load(open(os.path.join(DATA, "lab", name, "metrics.json")))


def g(d, *path, default=None):
    for k in path:
        if d is None or not isinstance(d, dict) or k not in d:
            return default
        d = d[k]
    return d


def fmt(v, nd=3):
    if v is None:
        return "-"
    if isinstance(v, bool):
        return str(v)
    if isinstance(v, int):
        return f"{v:,}"
    if abs(v) >= 1000:
        return f"{v:,.0f}"
    if abs(v) >= 10:
        return f"{v:.1f}"
    return f"{v:.{nd}g}"


def table(rows, head):
    out = ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    for r in rows:
        out.append("| " + " | ".join(r) + " |")
    return "\n".join(out)


def pooled(m):
    """Window numbers summed or pooled over all windows."""
    w = m["windows"]
    p = {"land_km2": 0.0, "made": 0, "kept": 0, "made_km2": 0.0, "kept_km2": 0.0, "made_deeper_20": 0,
         "kept_deeper_20": 0, "origins_made": {}, "origins_kept": {}, "km": {k: 0.0 for k in RIVER_TYPES},
         "km_total": 0.0, "cascade_km": 0.0, "valley": {}, "glacial_mean_m": 0.0, "till_mean_m": 0.0}
    vb = {}
    for r in w.values():
        lk, lm = r["lakes_kept"], r.get("lakes_made") or {}
        land = lk["land_km2"]
        p["land_km2"] += land
        p["kept"] += lk["count"]
        p["made"] += lm.get("count", 0)
        p["kept_km2"] += lk.get("lake_km2", 0.0)
        p["made_km2"] += lm.get("lake_km2", 0.0)
        p["kept_deeper_20"] += lk.get("lakes_deeper_than_20m", 0)
        p["made_deeper_20"] += lm.get("lakes_deeper_than_20m", 0)
        for st, src in (("kept", lk), ("made", lm)):
            for o, v in (src.get("by_origin") or {}).items():
                p[f"origins_{st}"][o] = p[f"origins_{st}"].get(o, 0) + v["count"]
        for k in RIVER_TYPES:
            p["km"][k] += g(r, "rivers", "km_by_type", k, default=0.0)
        p["km_total"] += g(r, "rivers", "km_total", default=0.0)
        p["cascade_km"] += g(r, "rivers", "cascade_km", default=0.0)
        for grp in ("all", "glaciated", "never_ice"):
            v = g(r, "valleys", grp)
            if v and v.get("n"):
                d = vb.setdefault(grp, [0, 0.0, 0.0])
                d[0] += v["n"]
                d[1] += v["n"] * v["b_p50"]
                d[2] += v["n"] * v["u_share"]
        p["glacial_mean_m"] += land * (g(r, "erosion", "glacial_mean_m", default=0.0) or 0.0)
        p["till_mean_m"] += land * (g(r, "glaciers", "till_m_mean_land", default=0.0) or 0.0)
    for grp, (n, bs, us) in vb.items():
        p["valley"][grp] = {"n": n, "b": bs / n, "u": us / n}
    if p["land_km2"] > 0:
        p["glacial_mean_m"] /= p["land_km2"]
        p["till_mean_m"] /= p["land_km2"]
    return p


def guard(m, ref):
    """Terrain character per class of window: (class, key, value, ref, inside the band)."""
    def by_class(mm):
        out = {}
        for r in mm["windows"].values():
            c = r["site"]["class"]
            d = out.setdefault(c, {k: [] for k in GUARD_KEYS})
            for k in GUARD_KEYS:
                d[k].append(r["landform"][k])
        return {c: {k: sum(v) / len(v) for k, v in d.items()} for c, d in out.items()}
    a, b = by_class(m), by_class(ref)
    rows = []
    for c in b:
        for k in GUARD_KEYS:
            va, vb = a.get(c, {}).get(k), b[c][k]
            ok = va is not None and abs(va - vb) <= GUARD_REL * max(abs(vb), 1e-9)
            rows.append((c, k, va, vb, ok))
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("name")
    ap.add_argument("ref")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    m, r = load(a.name), load(a.ref)
    md = [f"# {a.name} against {a.ref}", ""]
    # L0
    rows = []
    for label, path in (("lakes made (count)", ("lakes_made", "count")),
                        ("lakes made (share of land)", ("lakes_made", "lake_share_of_land")),
                        ("lakes kept (count)", ("lakes_kept", "count")),
                        ("lakes kept (share of land)", ("lakes_kept", "lake_share_of_land")),
                        ("ice today (share of land)", ("ice", "final_ice_land_frac")),
                        ("ice at most (share of land)", ("ice", "max_ice_land_frac")),
                        ("ice reaches (north, deg, final)", ("ice", "eq_limit_n_final")),
                        ("ever under ice (share of land)", ("ice", "land_ever_glaciated_frac")),
                        ("ice volume today (km3)", ("glaciers", "volume_km3")),
                        ("ice thickness p50 / max ever (m)", None),
                        ("warm-based share of ice time", ("glaciers", "warm_time_share")),
                        ("sliding speed at its fastest, p90 (m/yr)", ("glaciers", "ub_max_p90")),
                        ("glacial erosion, mean over land (m)", ("erosion", "glacial_mean_m")),
                        ("glacial erosion, p99 (m)", ("erosion", "glacial_p99_m")),
                        ("till, mean over land (m)", ("glaciers", "till_m_mean_land")),
                        ("till >= 10 m (share of land)", ("glaciers", "till_ge_10m_land_frac")),
                        ("fluvial erosion, mean (m)", ("erosion", "fluvial_mean_m")),
                        ("threshold hillslopes, mean (m)", ("erosion", "threshold_mean_m")),
                        ("lateral, mean (m)", ("erosion", "lateral_mean_m")),
                        ("deposit, mean (m)", ("erosion", "deposit_mean_m")),
                        ("relief p50 (m)", ("landform", "relief_p50")),
                        ("relief p90 (m)", ("landform", "relief_p90")),
                        ("slope p90", ("landform", "slope_p90")),
                        ("mean land height (m)", ("landform", "mean_h_land"))):
        if path is None:
            va = f"{fmt(g(m, 'l0', 'glaciers', 'H_p50'))} / {fmt(g(m, 'l0', 'glaciers', 'H_max_ever'))}"
            vb = f"{fmt(g(r, 'l0', 'glaciers', 'H_p50'))} / {fmt(g(r, 'l0', 'glaciers', 'H_max_ever'))}"
            rows.append([label, va, vb])
            continue
        rows.append([label, fmt(g(m, "l0", *path)), fmt(g(r, "l0", *path))])
    md += ["## L0 globe", "", table(rows, ["", a.name, a.ref]), ""]
    # windows pooled
    pm, pr = pooled(m), pooled(r)
    share = (lambda p: "-" if p["land_km2"] <= 0 else
             f"{100 * p['made_km2'] / p['land_km2']:.2f}% / {100 * p['kept_km2'] / p['land_km2']:.3f}%")
    rows = [["land (km2)", fmt(pm["land_km2"]), fmt(pr["land_km2"])],
            ["lakes made / kept", f"{pm['made']} / {pm['kept']}", f"{pr['made']} / {pr['kept']}"],
            ["lake share of land, made / kept",
             share(pm), share(pr)],
            ["lakes deeper than 20 m, made / kept", f"{pm['made_deeper_20']} / {pm['kept_deeper_20']}",
             f"{pr['made_deeper_20']} / {pr['kept_deeper_20']}"]]
    for o in sorted(set(pm["origins_made"]) | set(pr["origins_made"]) | set(pm["origins_kept"])
                    | set(pr["origins_kept"])):
        rows.append([f"origin {o}, made / kept", f"{pm['origins_made'].get(o, 0)} / {pm['origins_kept'].get(o, 0)}",
                     f"{pr['origins_made'].get(o, 0)} / {pr['origins_kept'].get(o, 0)}"])
    rows.append(["river length (km)", fmt(pm["km_total"]), fmt(pr["km_total"])])
    for k in RIVER_TYPES:
        rows.append([f"  {k} (% of length)", f"{100 * pm['km'][k] / max(pm['km_total'], 1e-9):.1f}",
                     f"{100 * pr['km'][k] / max(pr['km_total'], 1e-9):.1f}"])
    rows.append(["cascade reaches (km)", fmt(pm["cascade_km"]), fmt(pr["cascade_km"])])
    for grp in ("glaciated", "never_ice", "all"):
        va, vb = pm["valley"].get(grp), pr["valley"].get(grp)
        f_ = (lambda v: "-" if not v else f"b {v['b']:.2f}, U {100 * v['u']:.0f}% (n {v['n']})")
        rows.append([f"valley shape, {grp}", f_(va), f_(vb)])
    rows.append(["glacial erosion, mean (m)", fmt(pm["glacial_mean_m"]), fmt(pr["glacial_mean_m"])])
    rows.append(["till, mean (m)", fmt(pm["till_mean_m"]), fmt(pr["till_mean_m"])])
    md += ["## Windows, pooled", "", table(rows, ["", a.name, a.ref]), ""]
    # the guard on the whole globe (P0 report, section 7)
    rows = []
    n_out = 0
    lf, lr = g(m, "l0", "landform") or {}, g(r, "l0", "landform") or {}
    for k in ("relief_p50", "relief_p90", "slope_p50", "slope_p90", "mean_h_land"):
        va, vb = lf.get(k), lr.get(k)
        ok = va is not None and vb is not None and abs(va - vb) <= GUARD_REL * abs(vb)
        n_out += not ok
        rows.append([k, fmt(va), fmt(vb), "+-15%", "ok" if ok else "**out**"])
    for c, vb in (lr.get("relief_classes") or {}).items():
        va = (lf.get("relief_classes") or {}).get(c)
        ok = va is not None and abs(va - vb) <= 0.05
        n_out += not ok
        rows.append([f"share {c}", fmt(va), fmt(vb), "+-0.05", "ok" if ok else "**out**"])
    md += [f"## Terrain guard, L0 globe: {n_out} of {len(rows)} outside", "",
           table(rows, ["measure", a.name, a.ref, "band", ""]), ""]
    # the same per class of window (for information: windows are small samples)
    gr = guard(m, r)
    rows = [[c, k, fmt(va), fmt(vb), "ok" if ok else "**out**"] for c, k, va, vb, ok in gr]
    n_out = sum(1 for x in gr if not x[4])
    md += [f"## Terrain character per class of window (+- {int(100 * GUARD_REL)}%, for information): {n_out} of "
           f"{len(gr)} outside", "",
           table(rows, ["class", "measure", a.name, a.ref, ""]), ""]
    text = "\n".join(md)
    out = a.out or os.path.join(DATA, "lab", a.name, "compare_" + a.ref + ".md")
    with open(out, "w") as f:
        f.write(text)
    print(text)


if __name__ == "__main__":
    main()
