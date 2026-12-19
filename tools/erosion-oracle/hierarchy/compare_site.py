"""Compare an oracle site window (truth) with its parent upsampled and the ground the game draws there.

    python compare_site.py SITE_LEVEL_DIR GAME_BAKE_DIR [--json OUT]

SITE_LEVEL_DIR: run_site.py's output for one level (h.npy, target.npy, ocean.npy, meta.json).
GAME_BAKE_DIR: bakeGround.mjs WINDOW=... output for the same level's core cells (ground.f32, window.json), sampled at
cell centres (i0 + 0.5): the same cells as the core.
Prints and writes stats (terrain_stats.py) of each over the core, land only (cells under sea level set to sea level),
and the cell-for-cell RMS of game - truth and target - truth.
"""
from __future__ import annotations

import argparse
import json
import os

import numpy as np

from terrain_stats import stats


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("site")
    ap.add_argument("bake")
    ap.add_argument("--json", default=None)
    a = ap.parse_args()
    meta = json.load(open(os.path.join(a.site, "meta.json")))
    r = meta["region"]
    nx, ny, halo = r["nx"], r["ny"], r["halo"]
    ld = lambda k: np.load(os.path.join(a.site, k + ".npy")).reshape(ny, nx)
    sl = (slice(halo, ny - halo), slice(halo, nx - halo))
    truth, target = ld("h")[sl], ld("target")[sl]
    win = json.load(open(os.path.join(a.bake, "window.json")))
    g = np.fromfile(os.path.join(a.bake, "ground.f32"), dtype=np.float32)
    n = int(round(np.sqrt(g.size)))
    game = g.reshape(n, n)[: ny - 2 * halo, : nx - 2 * halo].astype(np.float64)
    sea = meta.get("sea_level", -50.0)
    dx = (np.pi / 2) * meta["radius"] / r["N"]
    out = {"site": a.site, "dx_m": dx, "land_share": float((truth > sea).mean())}
    for name, h in (("truth", truth), ("target", target), ("game", game)):
        out[name] = stats(np.maximum(h, sea), dx)
    land = truth > sea
    out["rms_game_truth_m"] = float(np.sqrt(((game - truth)[land] ** 2).mean()))
    out["rms_target_truth_m"] = float(np.sqrt(((target - truth)[land] ** 2).mean()))
    out["mean_game_truth_m"] = float((game - truth)[land].mean())
    if a.json:
        json.dump(out, open(a.json, "w"), indent=1)
    keys = [k for k in out["truth"] if k not in ("cells", "dx_m")]
    print(f"{'':16s}{'truth':>11s}{'target':>11s}{'game':>11s}")
    for k in keys:
        print(f"{k:16s}" + "".join(f"{out[w][k]:11.4f}" for w in ("truth", "target", "game")))
    print("rms game-truth %.2f m, target-truth %.2f m, mean game-truth %.2f m, land %.2f" % (out["rms_game_truth_m"], out["rms_target_truth_m"], out["mean_game_truth_m"], out["land_share"]))


if __name__ == "__main__":
    main()
