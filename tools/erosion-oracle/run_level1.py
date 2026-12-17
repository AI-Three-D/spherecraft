"""Level 1: the whole planet at N = 1024 per face (256 m at face centres), refined from level 0.

No windows, so no rims or injected inflow: drainage is solved for the whole planet and every river is complete.

  python run_level1.py --l0 DATA/l0 --game DATA/inputs/planet-1024.f32 --out DATA/l1
"""
from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np

from oracle import core, sphere, climate, lem, render, hydro, fields, levels

SEA = levels.SEA
R = levels.R_PLANET


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--l0", required=True)
    ap.add_argument("--game", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--steps", type=int, default=None)
    ap.add_argument("--route-nbrs", type=int, choices=(4, 8), default=None,
                    help="routing neighbours (lem.ProcessParams.route_nbrs); default the level's")
    ap.add_argument("--corner-cut", action="store_true", help="lem.ProcessParams.corner_cut")
    args = ap.parse_args()
    levels.check_radius(levels.input_radius(args.game), args.game)
    with open(os.path.join(args.l0, "meta.json")) as f:
        levels.check_radius(json.load(f).get("radius"), args.l0)
    # the parent's tectonic forcing (its constants, checked by its fingerprint) before anything reads them
    adopted = levels.adopt_parent_forcing(args.l0)
    os.makedirs(args.out, exist_ok=True)
    t0 = time.time()
    spec = levels.level_spec(1)
    N = spec.N
    a = np.fromfile(args.game, np.float32).reshape(6 * N * N, 4).astype(np.float64)
    h_game, temp, hum = a[:, 0], a[:, 1], a[:, 2]
    del a
    g = sphere.planet_graph(N, R)
    print("graph", g.n, round(time.time() - t0, 1), "s", flush=True)
    d = g.xyz / R
    parent = levels.PlanetParent(args.l0)
    target = parent.sample("h", d, cubic=True)
    ocean = levels.child_sea(g, h_game, parent, d)
    status = ocean.astype(np.uint8)
    floor = levels.land_floor(h_game, ocean)
    target = levels.clamp_target(target, h_game, ocean)
    dx = levels.face_dx(N)
    runoff, wb_past = climate.erosion_runoff(temp, hum)
    wb = climate.water_balance(temp, hum)
    rock = fields.rock(g.xyz, dx)
    strength = fields.strength(g.xyz, dx)
    P = spec.params
    if args.steps:
        P = lem.ProcessParams(**{**P.to_dict(), "steps": args.steps})
    if args.route_nbrs:
        P = lem.ProcessParams(**{**P.to_dict(), "route_nbrs": args.route_nbrs})
    if args.corner_cut:
        P = lem.ProcessParams(**{**P.to_dict(), "corner_cut": True})
    tect = levels.parent_is_tectonic(args.l0)
    extra, tinfo = (levels.tectonic_forcing(g, dx, P, temp, hum, h_game, parent, d, target, ocean, None, 1) if tect
                    else ({}, {"init_target": target, "t_frac0": None}))
    init = levels.initial_surface(g, tinfo["init_target"], status, spec, dx, floor)
    proj = levels.planet_block_projector(g, N, target, status) if spec.coupling == "block" else None
    F = lem.Forcing(target=target, status=status, runoff=runoff, lake_net=wb_past["lake_net"], rock=rock,
                    floor=floor, projector=proj, strength=strength, **extra)
    st = lem.evolve(g, init, F, P)
    hy = hydro.hydrology(g, st.h, status, wb["R"], wb["lake_net"], sea_level=SEA)
    np.save(os.path.join(args.out, "ocean.npy"), ocean.astype(np.uint8))
    save = {"h": st.h, "target": target, "h_game": h_game, "alluvium": st.alluvium, "uplift": st.uplift,
            "rock": rock, "strength": strength, "temp": temp, "hum": hum, "Q_erosion": st.Q, "qs": st.qs,
            "uplift_total": st.uplift * P.dt * P.steps + extra.get("uplift0", 0.0)}
    if tect:
        save.update(levels.tectonic_fields(extra["rock_params"], st.h, save["uplift_total"]))
    if st.ice is not None:
        save["ice_flux"] = st.ice
    for k, v in save.items():
        np.save(os.path.join(args.out, k + ".npy"), v.astype(np.float32))
    np.save(os.path.join(args.out, "receiver_erosion.npy"), st.routing.srcv)
    hydro.save(hy, args.out)
    meta = {"level": 1, "N": N, "radius": R, "sea_level": SEA, "parent": os.path.abspath(args.l0), "tectonic": tect,
            "params": P.to_dict(), "coupling": spec.coupling, "noise": {"amp": spec.noise_amp, "top": spec.noise_top},
            "history": st.history, "seconds": time.time() - t0, "hydro": hy["summary"],
            "filled_cells": st.filled_cells, "breached_cells": st.breached_cells, "t_frac0": tinfo["t_frac0"]}
    if tect:
        levels.save_snapshot(args.out, st, extra.get("uplift0", 0.0), meta)
        meta["forcing"] = levels.forcing_record(args.out, adopted)
    with open(os.path.join(args.out, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    imgs = []
    for face in range(6):
        sl = slice(face * N * N, (face + 1) * N * N)
        k = 4
        hh = st.h[sl].reshape(N, N)[::k, ::k]
        q = hy["Q_m3s"][sl].reshape(N, N)
        qd = q.reshape(N // k, k, N // k, k).max(axis=(1, 3))
        ld = hy["lake_depth"][sl].reshape(N, N)[::k, ::k]
        imgs.append(render.label(render.render(hh, dx * k, lake_depth=ld, river_q=qd, river_q_min=5.0,
                                               river_q_max=500.0), f"face {face} L1"))
    render.grid(imgs, 3).save(os.path.join(args.out, "overview.png"))
    print("done", round(time.time() - t0, 1), "s", hy["summary"], flush=True)


if __name__ == "__main__":
    main()
