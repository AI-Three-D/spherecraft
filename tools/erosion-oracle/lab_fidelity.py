"""Does the lab predict the whole planet? The lab's windows against the same windows cut out of a whole-planet L1.

  python lab_fidelity.py NAME PLANET_L1_DIR

Both must come from the same L0 (the lab's baseline L0 is bit-identical to l0-t18c, the parent of l1-t18). A window
that crosses a cube-face edge cannot be cut from the planet's face grids and is skipped. Writes
DATA/lab/NAME/fidelity.json: per window and pooled, relief, slope, lake share and river length by type, both ways.
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np

from oracle import hydrometrics as hm
from oracle import levels

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.abspath(os.path.join(HERE, "../../../spherecraft-erosion-data/oracle"))


def pick(r):
    lf = r["landform"]
    rv = r["rivers"]
    return {"relief_p50": lf["relief_p50"], "relief_p90": lf["relief_p90"], "slope_p50": lf["slope_p50"],
            "slope_p90": lf["slope_p90"], "classes": lf["relief_classes"],
            "lake_share": r["lakes_kept"]["lake_share_of_land"], "lakes": r["lakes_kept"]["count"],
            "river_km": rv.get("km_total", 0.0), "river_km_by_type": rv.get("km_by_type", {})}


def main():
    name, planet = sys.argv[1], sys.argv[2]
    lab = os.path.join(DATA, "lab", name)
    metrics = json.load(open(os.path.join(lab, "metrics.json")))
    out = {"planet": planet, "windows": {}}
    for site, r in metrics["windows"].items():
        reg = levels.Region(**hm.Level(os.path.join(lab, "sites", site, "L1")).meta["region"])
        N = reg.N
        if reg.i0 < 0 or reg.j0 < 0 or reg.i0 + reg.nx > N or reg.j0 + reg.ny > N:
            out["windows"][site] = {"skipped": "crosses a face edge"}
            continue
        p = hm.measure(planet, region=reg)
        out["windows"][site] = {"class": r["site"]["class"], "lab": pick(r), "planet": pick(p)}
        print(site, json.dumps({k: (round(out["windows"][site]["lab"][k], 3), round(out["windows"][site]["planet"][k], 3))
                                for k in ("relief_p50", "slope_p50", "lake_share", "river_km")}), flush=True)
    ok = [v for v in out["windows"].values() if "lab" in v]
    if ok:
        def pooled(side, key):
            return float(np.mean([v[side][key] for v in ok]))
        out["pooled"] = {k: {"lab": pooled("lab", k), "planet": pooled("planet", k)}
                         for k in ("relief_p50", "relief_p90", "slope_p50", "slope_p90", "lake_share", "river_km")}
        types = ok[0]["lab"]["river_km_by_type"].keys()
        out["pooled"]["river_km_by_type"] = {t: {"lab": float(sum(v["lab"]["river_km_by_type"].get(t, 0) for v in ok)),
                                                 "planet": float(sum(v["planet"]["river_km_by_type"].get(t, 0) for v in ok))}
                                             for t in types}
    with open(os.path.join(lab, "fidelity.json"), "w") as f:
        json.dump(out, f, indent=1)
    print(json.dumps(out.get("pooled"), indent=1))


if __name__ == "__main__":
    main()
