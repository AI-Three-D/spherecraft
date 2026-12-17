"""Level 0: the whole planet on the cube-sphere grid (N per face), millions of years of uplift and erosion.

The game's sampled terrain is only the target for the projection at scale sigma (continents, ranges, basins).
Everything shorter is built by the processes: valleys, ridges, river networks, alluvial floors and lakes.

  python run_level0.py --input ../../../spherecraft-erosion-data/oracle/inputs/planet-512.f32 --out DIR
"""
from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np

from oracle import core, sphere, climate, lem, render, hydro, fields, levels, tectonics
from oracle import ice as icemod

SEA = -50.0
R = levels.R_PLANET


def load_input(path, N_in):
    a = np.fromfile(path, np.float32).reshape(6 * N_in * N_in, 4).astype(np.float64)
    return a[:, 0], a[:, 1], a[:, 2]


def level0_params(args):
    return lem.ProcessParams(
        dt=args.dt, steps=args.steps, K=args.K, m=0.45, G=args.G, D=args.D, sc=args.sc, sc_rock=0.35,
        p_hill=1.1, a_channel=2.0e6, rock_amp=args.rock_amp, sigma=args.sigma, relax=1.0,
        lake_evaporation=True, sed_iters=3, log_every=25)


def parser():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--n-in", type=int, default=512)
    ap.add_argument("--N", type=int, default=256)
    ap.add_argument("--out", required=True)
    ap.add_argument("--steps", type=int, default=1000)
    ap.add_argument("--dt", type=float, default=20e3)
    ap.add_argument("--K", type=float, default=1.0e-5)
    ap.add_argument("--G", type=float, default=1.0)
    ap.add_argument("--D", type=float, default=0.05)
    ap.add_argument("--sc", type=float, default=0.6)
    ap.add_argument("--sigma", type=float, default=6000.0)
    ap.add_argument("--rock-amp", type=float, default=0.7)
    ap.add_argument("--rock-wavelength", type=float, default=16000.0)
    ap.add_argument("--init-sigma", type=float, default=3000.0)
    ap.add_argument("--noise-amp", type=float, default=30.0)
    ap.add_argument("--seed", type=int, default=7)
    # --tectonic: the relief made by the planet's own uplift history and rock (oracle/tectonics.py) from a low
    # peneplain, the game's coastline kept; without it, the game's terrain is the target of the projection
    ap.add_argument("--tectonic", action="store_true")
    ap.add_argument("--lateral", type=float, default=tectonics.LATERAL)
    # --tect HILLS=0.25,SWELL=0.3: tectonic or climate module constants for this run (recorded in meta.json "forcing";
    # its child levels adopt them, see levels.adopt_parent_forcing)
    ap.add_argument("--tect", default="")
    # --ice: glaciers and ice sheets as a physical layer (oracle/ice.py) in place of the drainage-routed glaciers;
    # --ice-config: its parameters (JSON text or a .json file), recorded in meta.json "ice" and adopted by children
    ap.add_argument("--ice", action="store_true")
    ap.add_argument("--ice-config", default="")
    # --isostasy: the crust floats (lem.Forcing.isostasy): JSON text or a .json file, {} for the defaults
    # (compensation 0.82, flex_m 25000, ice true); recorded in meta.json "isostasy" and adopted by children
    ap.add_argument("--isostasy", default=None)
    return ap


def ice_config(text):
    if not text:
        return {}
    if text.strip().startswith("{"):
        return json.loads(text)
    with open(text) as f:
        return json.load(f)


def main(argv=None):
    run(parser().parse_args(argv))


def run(args, recorder_fn=None):
    """recorder_fn: optional callable(graph, t_frac0) -> labrec.Recorder (the lab); its record is saved in args.out."""
    levels.check_radius(levels.input_radius(args.input), args.input)
    os.makedirs(args.out, exist_ok=True)
    t0 = time.time()

    h_in, temp_in, hum_in = load_input(args.input, args.n_in)
    k = args.n_in // args.N
    h_game = sphere.downsample_planet(h_in, args.n_in, k)
    temp = sphere.downsample_planet(temp_in, args.n_in, k)
    hum = sphere.downsample_planet(hum_in, args.n_in, k)

    g = sphere.planet_graph(args.N, R)
    print("graph", g.n, "nodes", round(time.time() - t0, 1), "s", "threads", core.num_threads(), flush=True)

    ocean = levels.sea_mask(g, h_game <= SEA, min_area_m2=levels.MIN_SEA_KM2 * 1e6)
    status = ocean.astype(np.uint8)
    target = np.where(ocean, SEA, h_game)
    floor = levels.land_floor(h_game, ocean)
    runoff, wb_past = climate.erosion_runoff(temp, hum)
    wb = climate.water_balance(temp, hum)
    dx = 2 * R / args.N
    rock = fields.rock(g.xyz, dx)

    P = level0_params(args)
    prov = None
    if args.tectonic:
        levels.apply_forcing_config(levels.parse_forcing_overrides(args.tect))
        prov = tectonics.provinces(g.xyz, dx)
        init = tectonics.peneplain(g.xyz) + fields.roughness(g.xyz, dx, args.noise_amp, 4000.0)
        init = np.where(ocean, SEA, np.maximum(init, np.maximum(floor, SEA) + 1.0))
        target = np.where(ocean, SEA, init)
        F = lem.Forcing(target=target, status=status, runoff=runoff, lake_net=wb_past["lake_net"],
                        rock=np.zeros(g.n), floor=np.where(ocean, SEA, SEA + 0.5),
                        uplift_rate=lambda t: tectonics.uplift_rate(prov, t),
                        runoff_fn=climate.relief_climate(temp, hum, h_game),
                        rock_params=tectonics.Rock(prov, g.xyz, dx, args.K, args.sc, args.D, args.G, args.lateral),
                        snapshot_t_frac=levels.child_start_frac(0, args.dt * args.steps),
                        glacier_fn=tectonics.GlacierClimate(temp, hum, h_game, 0.0))
        P = lem.ProcessParams(**{**P.to_dict(), "relax": 0.0, "lateral": args.lateral})
        if args.ice:
            icem = icemod.IceModel(g, temp, hum, h_game, status, ocean, icemod.IceParams.from_dict(
                ice_config(args.ice_config)), t0=0.0, radius=R, sea_level=SEA)
            icem.frame_from = levels.child_start_frac(0, args.dt * args.steps)
            F.glacier_fn = None
            F.ice_model = icem
        if args.isostasy is not None:
            F.isostasy = {"compensation": 0.82, "flex_m": 25000.0, "ice": True,
                          **(ice_config(args.isostasy) if args.isostasy.strip() not in ("", "{}") else {})}
    else:
        init = core.lowpass(g, np.where(ocean, 0.0, target - SEA), args.init_sigma, fixed=status) + SEA
        init += fields.roughness(g.xyz, dx, args.noise_amp, 4000.0)
        init = np.where(ocean, SEA, np.maximum(init, floor + 0.5))
        F = lem.Forcing(target=target, status=status, runoff=runoff, lake_net=wb_past["lake_net"], rock=rock,
                        floor=floor)
    recorder = recorder_fn(g, 0.0) if recorder_fn is not None else None
    st = lem.evolve(g, init, F, P, recorder=recorder)
    if recorder is not None:
        recorder.save(args.out)

    hy = hydro.hydrology(g, st.h, status, wb["R"], wb["lake_net"], sea_level=SEA)
    np.save(os.path.join(args.out, "h.npy"), st.h.astype(np.float32))
    np.save(os.path.join(args.out, "h_game.npy"), h_game.astype(np.float32))
    np.save(os.path.join(args.out, "ocean.npy"), ocean.astype(np.uint8))
    np.save(os.path.join(args.out, "alluvium.npy"), st.alluvium.astype(np.float32))
    np.save(os.path.join(args.out, "uplift.npy"), st.uplift.astype(np.float32))
    np.save(os.path.join(args.out, "rock.npy"), rock.astype(np.float32))
    np.save(os.path.join(args.out, "temp.npy"), temp.astype(np.float32))
    np.save(os.path.join(args.out, "hum.npy"), hum.astype(np.float32))
    np.save(os.path.join(args.out, "Q_erosion.npy"), st.Q.astype(np.float32))
    np.save(os.path.join(args.out, "qs.npy"), st.qs.astype(np.float32))
    np.save(os.path.join(args.out, "receiver_erosion.npy"), st.routing.srcv)
    np.save(os.path.join(args.out, "uplift_total.npy"), (st.uplift * args.dt * args.steps).astype(np.float32))
    if st.ice is not None:
        np.save(os.path.join(args.out, "ice_flux.npy"), st.ice.astype(np.float32))
    if F.ice_model is not None:
        icemod.save(F.ice_model, args.out)
        if st.snapshot is not None and "ice_H" in st.snapshot:
            np.save(os.path.join(args.out, "ice_H_snap.npy"), st.snapshot["ice_H"].astype(np.float32))
    if prov is not None:
        for k in ("belt", "age", "plateau", "basin", "hard", "strata", "meso", "swell", "swell_end", "plateau_start",
                  "dome", "dome_start", "hills", "ranges", "range_age"):
            np.save(os.path.join(args.out, "prov_" + k + ".npy"), getattr(prov, k).astype(np.float32))
    hydro.save(hy, args.out)
    meta = {"N": args.N, "radius": R, "tectonic": bool(args.tectonic), "sea_level": SEA, "params": P.to_dict(), "args": vars(args),
            "history": st.history, "seconds": time.time() - t0, "hydro": hy["summary"], "t_frac0": 0.0}
    if F.ice_model is not None:
        meta["ice"] = {"params": F.ice_model.P.to_dict(), "stats": F.ice_model.stats}
    if F.isostasy is not None:
        meta["isostasy"] = F.isostasy
    if args.tectonic:
        levels.save_snapshot(args.out, st, 0.0, meta)
        meta["forcing"] = levels.forcing_record(args.out, {"overrides": levels.parse_forcing_overrides(args.tect)})
    with open(os.path.join(args.out, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    imgs = []
    N = args.N
    for face in range(6):
        sl = slice(face * N * N, (face + 1) * N * N)
        dx = float(np.sqrt(g.area[sl].mean()))
        a = render.render(h_game[sl].reshape(N, N), dx, lake_depth=None)
        b = render.render(st.h[sl].reshape(N, N), dx, lake_depth=hy["lake_depth"][sl].reshape(N, N),
                          river_q=hy["Q_m3s"][sl].reshape(N, N), river_q_min=2.0, river_q_max=500.0,
                          alluvium=st.alluvium[sl].reshape(N, N))
        imgs += [render.label(a, f"face {face} game"), render.label(b, f"face {face} level0")]
    render.grid(imgs, 4).save(os.path.join(args.out, "overview.png"))
    print("done", round(time.time() - t0, 1), "s", hy["summary"], flush=True)


if __name__ == "__main__":
    main()
