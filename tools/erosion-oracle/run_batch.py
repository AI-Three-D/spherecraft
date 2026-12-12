"""Training-set batch: many site chains (L2 -> L3 -> L4) at deterministic land locations, from the planet L1.

  python run_batch.py --l1 DATA/l1 --game DATA/inputs/planet-1024.f32 --out DATA/batch --count 40 [--workers 3]

Window centres are a Fibonacci lattice on the sphere, shuffled by a fixed seed, kept where the L2 window is at least
--min-land land in the game's coastline. Every chain is the same code as run_site.py (no per-site settings), so the
set is a fixed function of (L1, game input, count, seed). Finished windows are skipped, so the batch can be resumed.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor

import numpy as np

from oracle import levels, sphere
from run_site import region_for, review_image

HERE = os.path.dirname(os.path.abspath(__file__))


def candidate_directions(count, seed, game, min_land, pool=4096):
    k = np.arange(pool) + 0.5
    phi = np.arccos(1 - 2 * k / pool)
    th = np.pi * (1 + 5 ** 0.5) * k
    d = np.stack([np.cos(th) * np.sin(phi), np.cos(phi), np.sin(th) * np.sin(phi)], axis=1)
    d = d[np.random.default_rng(seed).permutation(pool)]
    out = []
    for v in d:
        reg = region_for(2, v)
        x, y = reg.xy()
        sub = (slice(None, None, 16), slice(None, None, 16))
        dd = sphere.direction(reg.face, x[sub], y[sub]).reshape(-1, 3)
        land = float((game.h(dd) > levels.SEA).mean())
        if land >= min_land:
            out.append(v)
        if len(out) >= count:
            break
    return np.array(out)


def run_one(args_tuple):
    idx, d, l1, game_path, out_root, threads = args_tuple
    os.environ["OMP_NUM_THREADS"] = str(threads)
    base = os.path.join(out_root, f"w{idx:03d}")
    os.makedirs(base, exist_ok=True)
    log = open(os.path.join(base, "log.txt"), "a")
    game = levels.GameInput(game_path, 1024)
    for L in (2, 3):
        out = os.path.join(base, f"L{L}")
        if os.path.exists(os.path.join(out, "meta.json")):
            continue
        parent = l1 if L == 2 else os.path.join(base, "L2")
        levels.run_region(parent, region_for(L, d), levels.level_spec(L), game, out, verbose=False)
        review_image(out, L, f"w{idx:03d}")
        print(f"L{L} done", file=log, flush=True)
    env = {**os.environ, "OMP_NUM_THREADS": str(threads)}
    if not os.path.exists(os.path.join(base, "L4", "meta.json")):
        subprocess.run([sys.executable, os.path.join(HERE, "run_riverbed.py"), "--l3", os.path.join(base, "L3"),
                        "--out", os.path.join(base, "L4")], stdout=log, stderr=log, env=env, check=True)
    subprocess.run([sys.executable, os.path.join(HERE, "review_site.py"), "--site-dir", base, "--planet-l1", l1,
                    "--out", os.path.join(base, "review")], stdout=log, stderr=log, env=env, check=False)
    from oracle import diagnostics
    rep = {L: diagnostics.region_report(os.path.join(base, f"L{L}")) for L in (2, 3)}
    with open(os.path.join(base, "site.json"), "w") as f:
        json.dump({"index": idx, "direction": [float(t) for t in d], "diagnostics": rep}, f, indent=1)
    return base


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--l1", required=True)
    ap.add_argument("--game", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--count", type=int, default=40)
    ap.add_argument("--seed", type=int, default=2026)
    ap.add_argument("--min-land", type=float, default=0.6)
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--threads", type=int, default=3)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    game = levels.GameInput(args.game, 1024)
    dirs = candidate_directions(args.count, args.seed, game, args.min_land)
    with open(os.path.join(args.out, "windows.json"), "w") as f:
        json.dump({"seed": args.seed, "min_land": args.min_land,
                   "directions": [[float(t) for t in v] for v in dirs]}, f, indent=1)
    jobs = [(i, v, args.l1, args.game, args.out, args.threads) for i, v in enumerate(dirs)]
    with ProcessPoolExecutor(args.workers) as ex:
        for base in ex.map(run_one, jobs):
            print("done", base, flush=True)


if __name__ == "__main__":
    main()
