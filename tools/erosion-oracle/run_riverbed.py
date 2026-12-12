"""Riverbed level (4 m) inside a finished L3 (16 m) window.

  python run_riverbed.py --l3 DATA/sites/alpine/L3 --out DATA/sites/alpine/L4 [--core 2048]
"""
from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np
from scipy import ndimage

from oracle import sphere, levels, hydro, rivers, riverbed, climate, render, view

R = levels.R_PLANET
SEA = levels.SEA


def tangent_frame(d):
    n = d / np.linalg.norm(d)
    ref = np.array([0.0, 1.0, 0.0]) if abs(n[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
    a = np.cross(n, ref)
    a /= np.linalg.norm(a)
    b = np.cross(n, a)
    return n, a, b


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--l3", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--core", type=int, default=2048)
    ap.add_argument("--q-min", type=float, default=0.03)
    args = ap.parse_args()
    t0 = time.time()
    os.makedirs(args.out, exist_ok=True)
    meta3 = json.load(open(os.path.join(args.l3, "meta.json")))
    reg3 = levels.Region(**meta3["region"])
    ld3 = lambda k: np.load(os.path.join(args.l3, k + ".npy"))
    h3 = ld3("h").astype(np.float64)
    status3 = ld3("status")
    g3 = sphere.tile_graph(reg3.face, reg3.N, reg3.i0, reg3.j0, reg3.nx, reg3.ny, R)
    wb = climate.water_balance(ld3("temp").astype(np.float64), ld3("hum").astype(np.float64))
    # today's inflow at the L3 rim, as used by run_region
    parent = levels.open_parent(meta3["parent"])
    qin = levels._today_inflow(parent, reg3)
    hy = hydro.hydrology(g3, h3, status3, wb["R"], wb["lake_net"], sea_level=SEA, inflow=qin)
    net = rivers.extract(g3, h3, hy, q_min=args.q_min, status=status3)
    rivers.save(net, args.out, "rivers_L3")
    # L4 grid: centred, 4x finer
    reg4 = reg3.child(args.core, 0)
    x4, y4 = reg4.xy()
    d4 = sphere.direction(reg4.face, x4, y4).reshape(-1, 3)
    p3 = levels.RegionParent(args.l3)
    h4 = p3.sample("h", d4, cubic=True).reshape(reg4.ny, reg4.nx)
    centre = d4[(reg4.ny // 2) * reg4.nx + reg4.nx // 2]
    n, a, b = tangent_frame(centre)

    def to_plane(xyz):
        u = xyz / np.linalg.norm(xyz, axis=1, keepdims=True)
        u = u / (u @ n)[:, None]  # gnomonic about the centre
        return np.stack([R * (u @ a), R * (u @ b)], axis=1)
    P4 = to_plane(d4 * R)
    X = P4[:, 0].reshape(reg4.ny, reg4.nx)
    Y = P4[:, 1].reshape(reg4.ny, reg4.nx)
    pts, att = riverbed.centrelines(net, to_plane, step=2.0)
    dx4 = levels.face_dx(reg4.N)
    hc, water, chan = riverbed.carve(h4, X, Y, pts, att, min_width=2.0 * dx4)
    # lakes: L3 lake levels, dilated by one L3 cell, against the 4 m terrain
    lk3 = hy["lake_depth"].reshape(reg3.ny, reg3.nx)
    lev3 = np.where(lk3 > 0, h3.reshape(reg3.ny, reg3.nx) + lk3, -np.inf)
    dil = lev3.copy()
    for dj in (-1, 0, 1):
        for di in (-1, 0, 1):
            dil = np.maximum(dil, np.roll(np.roll(lev3, dj, 0), di, 1))
    fi, fj = reg3.frac_index(d4)
    lev4 = dil[np.clip(np.rint(fj).astype(int), 0, reg3.ny - 1), np.clip(np.rint(fi).astype(int), 0, reg3.nx - 1)]
    lev4 = lev4.reshape(reg4.ny, reg4.nx)
    seed = (lk3 > 0)[np.clip(np.rint(fj).astype(int), 0, reg3.ny - 1),
                     np.clip(np.rint(fi).astype(int), 0, reg3.nx - 1)].reshape(reg4.ny, reg4.nx)
    wet4 = np.isfinite(lev4) & (lev4 > hc + 0.02)
    # keep only water connected to a 16 m lake cell (the dilation must not spill past an outlet)
    lab, nlab = ndimage.label(wet4)
    keep = np.zeros(nlab + 1, bool)
    keep[np.unique(lab[wet4 & seed])] = True
    keep[0] = False
    lake4 = keep[lab]
    ocean4 = hc <= SEA + 0.25
    wdepth = np.zeros_like(hc)
    wdepth[lake4] = (lev4 - hc)[lake4]
    rv = np.isfinite(water)
    wdepth[rv] = np.maximum(wdepth[rv], (water - hc)[rv])
    np.save(os.path.join(args.out, "h.npy"), hc.astype(np.float32))
    np.save(os.path.join(args.out, "h_l3_up.npy"), h4.astype(np.float32))
    np.save(os.path.join(args.out, "water_depth.npy"), wdepth.astype(np.float32))
    np.save(os.path.join(args.out, "channel.npy"), chan)
    np.save(os.path.join(args.out, "ocean.npy"), ocean4)
    audit = {"centreline_samples": int(len(pts)), "channel_cells": int(chan.sum()),
             "lake_cells": int(lake4.sum()), "lowered_cells": int((hc < h4 - 0.01).sum()),
             "max_cut_m": float((h4 - hc).max()), "seconds": time.time() - t0,
             "reaches": net["count"], "river_length_km": net["length_km"], "max_order": net["max_order"]}
    meta = {"level": 4, "region": reg4.to_dict(), "parent": os.path.abspath(args.l3), "q_min": args.q_min,
            "audit": audit}
    with open(os.path.join(args.out, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    dx = levels.face_dx(reg4.N)
    big = render.render(hc, dx, ocean=ocean4, lake_depth=np.where(lake4 | rv, wdepth + 1, 0))
    big.save(os.path.join(args.out, "overhead.png"))
    print(json.dumps(audit), flush=True)


if __name__ == "__main__":
    main()
