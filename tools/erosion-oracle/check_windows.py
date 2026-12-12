"""Window dependence: solve a level in two windows offset by a quarter window, compare the shared core.

  python check_windows.py --parent DATA/l1 --site alpine --level 2 --game DATA/inputs/planet-1024.f32 --out DATA/windows
"""
from __future__ import annotations

import argparse
import json
import os

import numpy as np
from scipy.spatial import cKDTree

from oracle import levels
from run_site import site_direction, WINDOWS


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--parent", required=True)
    ap.add_argument("--site", required=True)
    ap.add_argument("--level", type=int, default=2)
    ap.add_argument("--game", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--shift", type=int, default=None, help="offset in cells (default: core / 4)")
    args = ap.parse_args()
    d = site_direction(args.site)
    core, halo = WINDOWS[args.level]
    spec = levels.level_spec(args.level)
    game = levels.GameInput(args.game, 1024)
    a = levels.Region.around(d, spec.N, core, halo)
    sh = (args.shift or core // 4) // 4 * 4
    b = levels.Region(a.face, a.N, a.i0 + sh, a.j0 + sh, a.nx, a.ny, a.halo)
    outs = []
    for name, reg in (("a", a), ("b", b)):
        o = os.path.join(args.out, f"{args.site}-L{args.level}-{name}")
        if not os.path.exists(os.path.join(o, "meta.json")):
            levels.run_region(args.parent, reg, spec, game, o, verbose=False)
        outs.append(o)
    ld = lambda o, k: np.load(os.path.join(o, k + ".npy")).reshape(a.ny, a.nx)
    # shared core in a's indices
    ys = slice(halo + sh, a.ny - halo)
    xs = slice(halo + sh, a.nx - halo)
    ysb = slice(halo, a.ny - halo - sh)
    xsb = slice(halo, a.nx - halo - sh)
    ha, hb = ld(outs[0], "h")[ys, xs], ld(outs[1], "h")[ysb, xsb]
    ta = ld(outs[0], "target")[ys, xs]
    land = ld(outs[0], "status")[ys, xs] == 0
    ra, rb = (ha - ta)[land], (hb - ta)[land]
    qa, qb = ld(outs[0], "Q_m3s")[ys, xs], ld(outs[1], "Q_m3s")[ysb, xsb]
    rep = {"level": args.level, "shift_cells": sh, "shared_cells": int(land.sum()),
           "height_mae_m": float(np.abs(ha - hb)[land].mean()),
           "height_p95_m": float(np.percentile(np.abs(ha - hb)[land], 95)),
           "residual_rms_m": float(np.sqrt(np.mean(ra ** 2))),
           "residual_correlation": float(np.corrcoef(ra, rb)[0, 1])}
    for qmin in (0.5, 5.0):
        pa = np.argwhere((qa >= qmin) & land)
        pb = np.argwhere((qb >= qmin) & land)
        if len(pa) and len(pb):
            da, _ = cKDTree(pb).query(pa)
            db, _ = cKDTree(pa).query(pb)
            rep[f"rivers_Q{qmin}_within_2_cells"] = [float(np.mean(da <= 2)), float(np.mean(db <= 2))]
    with open(os.path.join(args.out, f"{args.site}-L{args.level}-windows.json"), "w") as f:
        json.dump(rep, f, indent=1)
    print(json.dumps(rep))


if __name__ == "__main__":
    main()
