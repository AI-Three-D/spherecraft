"""Training pairs for the hierarchical student, one file per (level, window).

Every input is something the runtime cascade has: the parent level's output (upsampled to this level's grid),
world-anchored fields evaluated at the cells, the game's own climate and coastline. Targets are this level's
outputs. Halo cells are included and flagged so a student can learn with context and be scored on the core.

    inputs  parent_h      parent heights, bicubic at this level's cells (m)
            parent_logq   log10(1 + parent discharge m^3/s, erosion climate), bilinear
            parent_alluv  parent alluvium thickness (m), bilinear
            rock          world-anchored rock field [-1, 1] (oracle/fields.py)
            strength      world-anchored hillslope-scale rock strength (oracle/fields.py)
            roughness     world-anchored initial roughness of this level (m)
            runoff        erosion-climate runoff (m/yr) from game temperature and humidity
            temp, hum     game climate
            ocean         sea mask: the game's coastline, only water connected to the parent's sea
            inflow_logq   log10(1 + discharge injected at the window rim, m^3/s)
            core          1 inside the scored core, 0 in the halo
    targets residual      h - parent_h (m): the level's own band; its mean over every 4x4 block (one parent
                          cell) is zero over land, which is the coupling every level is held to
            logq          log10(1 + discharge m^3/s, today's climate)
            lake_depth    m
            alluvium      m
            river_width   m (0 off-river)

  python export_training.py --sites DATA/sites --out DATA/training
"""
from __future__ import annotations

import argparse
import glob
import json
import os

import numpy as np

from oracle import levels, sphere, fields, climate, hydro


def export_region(d, out_path):
    meta = json.load(open(os.path.join(d, "meta.json")))
    reg = levels.Region(**meta["region"])
    ld = lambda k: np.load(os.path.join(d, k + ".npy"))
    x, y = reg.xy()
    dirs = sphere.direction(reg.face, x, y).reshape(-1, 3)
    xyz = dirs * levels.R_PLANET
    parent = levels.open_parent(meta["parent"])
    dx = levels.face_dx(reg.N)
    shp = (reg.ny, reg.nx)
    pq = parent.sample("Q_erosion", dirs, cubic=False) / hydro.YEAR_S
    runoff, _ = climate.erosion_runoff(ld("temp").astype(np.float64), ld("hum").astype(np.float64))
    arrays = {
        "parent_h": ld("target"),
        "parent_logq": np.log10(1 + np.maximum(pq, 0)),
        "parent_alluv": parent.sample("alluvium", dirs, cubic=False),
        "rock": ld("rock"),
        "strength": fields.strength(xyz, dx),
        "roughness": fields.roughness(xyz, dx, meta["noise"]["amp"], meta["noise"]["top"]),
        "runoff": runoff,
        "temp": ld("temp"),
        "hum": ld("hum"),
        "ocean": ld("ocean"),
        "inflow_logq": np.log10(1 + ld("inflow") / hydro.YEAR_S),
        "core": reg.core_mask().reshape(-1).astype(np.uint8),
        "residual": ld("h") - ld("target"),
        "logq": np.log10(1 + ld("Q_m3s")),
        "lake_depth": ld("lake_depth"),
        "alluvium": ld("alluvium"),
        "river_width": ld("river_width"),
    }
    exact = {"parent_h", "residual"}   # heights keep float32 (float16 would round 2 km to 1 m steps)
    arrays = {k: (v.reshape(shp).astype(np.float32 if k in exact else np.float16) if v.dtype.kind == "f"
                  else v.reshape(shp)) for k, v in arrays.items()}
    np.savez_compressed(out_path, **arrays, level=meta["level"], face=reg.face, N=reg.N, i0=reg.i0, j0=reg.j0,
                        halo=reg.halo, dx=dx)
    return out_path


def export_planet(d, out_dir, tile=256, min_land=0.3):
    """Whole-planet level (L1) cut into face tiles; the parent is the planet one level up. No rim, core = all."""
    meta = json.load(open(os.path.join(d, "meta.json")))
    N = meta["N"]
    ld = lambda k: np.load(os.path.join(d, k + ".npy"))
    parent = levels.open_parent(meta["parent"])
    dirs = sphere.planet_xyz(N, 1.0)
    dx = levels.face_dx(N)
    h, tgt = ld("h"), ld("target")
    temp, hum = ld("temp").astype(np.float64), ld("hum").astype(np.float64)
    ocean = ld("ocean").astype(np.uint8) if os.path.exists(os.path.join(d, "ocean.npy")) else \
        (ld("h_game") <= levels.SEA).astype(np.uint8)
    runoff, _ = climate.erosion_runoff(temp, hum)
    fields_all = {
        "parent_h": tgt, "rock": ld("rock"), "strength": fields.strength(dirs * levels.R_PLANET, dx), "runoff": runoff,
        "temp": temp, "hum": hum, "ocean": ocean,
        "residual": h - tgt, "logq": np.log10(1 + ld("Q_m3s")), "lake_depth": ld("lake_depth"),
        "alluvium": ld("alluvium"), "river_width": ld("river_width"),
    }
    written = []
    for f in range(6):
        for tj in range(0, N, tile):
            for ti in range(0, N, tile):
                jj, ii = np.meshgrid(np.arange(tj, tj + tile), np.arange(ti, ti + tile), indexing="ij")
                idx = (f * N * N + jj * N + ii).reshape(-1)
                if (1 - ocean[idx].mean()) < min_land:
                    continue
                dd = dirs[idx]
                arrays = {k: v[idx] for k, v in fields_all.items()}
                arrays["parent_logq"] = np.log10(1 + np.maximum(parent.sample("Q_erosion", dd, cubic=False)
                                                                / hydro.YEAR_S, 0))
                arrays["parent_alluv"] = parent.sample("alluvium", dd, cubic=False)
                arrays["roughness"] = fields.roughness(dd * levels.R_PLANET, dx, meta["noise"]["amp"],
                                                       meta["noise"]["top"])
                arrays["inflow_logq"] = np.zeros(idx.size)
                arrays["core"] = np.ones(idx.size, np.uint8)
                exact = {"parent_h", "residual"}
                arrays = {k: (np.asarray(v).reshape(tile, tile).astype(np.float32 if k in exact else np.float16)
                              if np.asarray(v).dtype.kind == "f" else np.asarray(v).reshape(tile, tile))
                          for k, v in arrays.items()}
                p = os.path.join(out_dir, f"L{meta['level']}_planet_f{f}_{tj:04d}_{ti:04d}.npz")
                np.savez_compressed(p, **arrays, level=meta["level"], face=f, N=N, i0=ti, j0=tj, halo=0, dx=dx)
                written.append(p)
    return written


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sites", required=True, help="directory of site chains (sites/ or batch/)")
    ap.add_argument("--planet-l1", default=None, help="also export the whole-planet L1 as face tiles")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    if args.planet_l1:
        n = len(export_planet(args.planet_l1, args.out))
        print("planet L1 tiles", n, flush=True)
    for d in sorted(glob.glob(os.path.join(args.sites, "*", "L[123]"))):
        site = os.path.basename(os.path.dirname(d))
        L = os.path.basename(d)
        p = export_region(d, os.path.join(args.out, f"{L}_{site}.npz"))
        print("wrote", p, flush=True)


if __name__ == "__main__":
    main()
