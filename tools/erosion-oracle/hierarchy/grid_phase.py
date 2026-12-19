"""How much a coarser grid shows through a finer height window: curvature by phase within the coarse cell.

    python grid_phase.py SITE_LEVEL_DIR [GAME_BAKE_DIR ...] [--period P]

For truth (h.npy), target (target.npy: the parent upsampled) and each game bake (ground.f32, the same core cells as
compare_site.py takes), the mean |second difference| along x and along y is grouped by the cell's index modulo P (the
coarse cell in fine cells, default: the level's N over 1024, L1's cells) on the face grid. Prints the largest group
over the mean, averaged over x and y: 1.0 is no imprint; a level drawn from the coarse grid's nodes, whose valleys are
kinks at the nodes, shows its period (L1 upsampled about 1.3 at L2).
"""
from __future__ import annotations

import argparse
import json
import os

import numpy as np


def phase_ratio(h, i0, j0, period):
    h = np.asarray(h, dtype=np.float64)
    cx = np.abs(h[:, 2:] - 2 * h[:, 1:-1] + h[:, :-2])
    cy = np.abs(h[2:, :] - 2 * h[1:-1, :] + h[:-2, :])
    gi = np.arange(1, h.shape[1] - 1) + i0
    gj = np.arange(1, h.shape[0] - 1) + j0
    px = np.array([cx[:, (gi % period) == q].mean() for q in range(period)])
    py = np.array([cy[(gj % period) == q, :].mean() for q in range(period)])
    return float((px.max() / px.mean() + py.max() / py.mean()) / 2)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("site")
    ap.add_argument("bakes", nargs="*")
    ap.add_argument("--period", type=int, default=None)
    a = ap.parse_args()
    meta = json.load(open(os.path.join(a.site, "meta.json")))
    r = meta["region"]
    nx, ny, halo = r["nx"], r["ny"], r["halo"]
    period = a.period or max(1, r["N"] // 1024)
    sl = (slice(halo, ny - halo), slice(halo, nx - halo))
    i0, j0 = r["i0"] + halo, r["j0"] + halo
    out = {}
    for name in ("h", "target"):
        out["truth" if name == "h" else name] = phase_ratio(np.load(os.path.join(a.site, name + ".npy")).reshape(ny, nx)[sl], i0, j0, period)
    for b in a.bakes:
        g = np.fromfile(os.path.join(b, "ground.f32"), dtype=np.float32)
        n = int(round(np.sqrt(g.size)))
        out[os.path.basename(b.rstrip("/"))] = phase_ratio(g.reshape(n, n)[: ny - 2 * halo, : nx - 2 * halo], i0, j0, period)
    print(json.dumps({"period": period, **{k: round(v, 3) for k, v in out.items()}}))


if __name__ == "__main__":
    main()
