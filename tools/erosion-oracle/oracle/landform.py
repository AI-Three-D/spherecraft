"""Landform statistics of a level (whole planet: L0, L1; or one window): how varied the terrain is, and what shape
its valleys are.

  python -m oracle.landform LEVEL_DIR [LEVEL_DIR ...]

- relief: local relief (max - min within RELIEF_RADIUS_M) on land, its classes (plains, rolling, hilly,
  mountainous) and how it varies between regions (REGION_M blocks): the spread of the blocks' median relief in
  log10 units, and the share of land in blocks of each class. A planet of one landform has a narrow spread.
- slope: land slope percentiles (m/m).
- valleys: across every river cell (Q >= q_min m^3/s, not lake), the rise of the ground at 1..8 cells to either
  side, perpendicular to the river. flatness = rise(2) / rise(8): about 0.25 for a V of straight walls, near 0 for
  a flat or U floor between steep walls, above 0.25 for a bowl that steepens toward the floor... (convex walls).
  floor width: where the rise first passes a tenth of rise(8) (m, both sides).
Face (or window) interiors only (cross-face neighbours are not read): a margin of 10 cells (a window: its halo,
if wider) is dropped.
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np

RELIEF_RADIUS_M = 2000.0
REGION_M = 32000.0
CLASSES = [("plains", 0, 50), ("rolling", 50, 150), ("hilly", 150, 400), ("mountainous", 400, 1e9)]
MARGIN = 10


def _maxmin_filter(a, r):
    """Max and min over a (2r+1)^2 square (separable), NaN-free input."""
    mx = a.copy()
    mn = a.copy()
    for ax in (0, 1):
        m1, m2 = mx.copy(), mn.copy()
        for k in range(1, r + 1):
            for s in (k, -k):
                sh = np.roll(mx, s, axis=ax)
                np.maximum(m1, sh, out=m1)
                sh = np.roll(mn, s, axis=ax)
                np.minimum(m2, sh, out=m2)
        mx, mn = m1, m2
    return mx, mn


def _bilinear(a, x, y):
    x = np.clip(x, 0, a.shape[1] - 1.001)
    y = np.clip(y, 0, a.shape[0] - 1.001)
    i = np.floor(x).astype(np.int64)
    j = np.floor(y).astype(np.int64)
    tx = x - i
    ty = y - j
    return ((a[j, i] * (1 - tx) + a[j, i + 1] * tx) * (1 - ty) + (a[j + 1, i] * (1 - tx) + a[j + 1, i + 1] * tx) * ty)


def report(level_dir, q_min=1.0, select=None):
    """select: optional boolean array of the level's cells (e.g. a climate band); only those are measured."""
    meta = json.load(open(os.path.join(level_dir, "meta.json")))
    N = meta["N"]
    R = meta.get("radius", 131072.0)
    dx = 2 * R / N   # cube-face cell (face centre)
    reg = meta.get("region")
    ny, nx = (reg["ny"], reg["nx"]) if reg else (N, N)
    nf = 1 if reg else 6
    margin = max(MARGIN, reg.get("halo", 0)) if reg else MARGIN   # a window's halo is the parent's, not its own
    ld = lambda k: np.load(os.path.join(level_dir, k + ".npy")).reshape(nf, ny, nx)
    h = ld("h").astype(np.float64)
    ocean = ld("ocean").astype(bool)
    lake = ld("lake_depth") > 0
    Q = ld("Q_m3s")
    rcv = ld("receiver").astype(np.int64)
    if not reg:   # planet receivers are global: keep those on the same face, as face-local indices
        off = (np.arange(6) * N * N)[:, None, None]
        rcv = np.where((rcv >= off) & (rcv < off + N * N), rcv - off, -1)
    rr = max(1, int(round(RELIEF_RADIUS_M / dx)))
    blk = max(4, int(round(REGION_M / dx)))
    rel_all, slope_all, block_rel, block_land = [], [], [], []
    rises = []
    for f in range(nf):
        a = h[f]
        land = ~ocean[f]
        inner = np.zeros_like(land)
        inner[margin:-margin, margin:-margin] = True
        mx, mn = _maxmin_filter(a, rr)
        rel = mx - mn
        gy, gx = np.gradient(a, dx)
        slope = np.hypot(gx, gy)
        sel = land & inner
        if select is not None:
            sel = sel & np.asarray(select, bool).reshape(nf, ny, nx)[f]
        rel_all.append(rel[sel])
        slope_all.append(slope[sel & ~lake[f]])
        for j0 in range(margin, ny - margin - blk + 1, blk):
            for i0 in range(margin, nx - margin - blk + 1, blk):
                m = sel[j0:j0 + blk, i0:i0 + blk]
                if m.mean() < 0.5:
                    continue
                block_rel.append(np.median(rel[j0:j0 + blk, i0:i0 + blk][m]))
                block_land.append(m.sum())
        # valleys: river cells, the flow direction from the receiver (same face only)
        jj, ii = np.nonzero(sel & ~lake[f] & (Q[f] >= q_min))
        r = rcv[f][jj, ii]
        ok = (r >= 0) & (r < nx * ny)
        jj, ii, r = jj[ok], ii[ok], r[ok]
        rj, ri = r // nx, r % nx
        fx, fy = (ri - ii).astype(np.float64), (rj - jj).astype(np.float64)
        ln = np.hypot(fx, fy)
        ok = ln > 0
        jj, ii, fx, fy, ln = jj[ok], ii[ok], fx[ok] / ln[ok], fy[ok] / ln[ok], ln[ok]
        px, py = -fy, fx
        h0 = a[jj, ii]
        rise = np.stack([0.5 * (_bilinear(a, ii + k * px, jj + k * py) + _bilinear(a, ii - k * px, jj - k * py)) - h0
                         for k in range(1, 9)], axis=1)
        rises.append(rise)
    rel_all = np.concatenate(rel_all)
    slope_all = np.concatenate(slope_all)
    block_rel = np.array(block_rel)
    block_land = np.array(block_land, np.float64)
    out = {"level": level_dir, "N": N, "cellM": round(dx, 1),
           "relief": {"radiusM": RELIEF_RADIUS_M, "p10": round(float(np.percentile(rel_all, 10))),
                      "p50": round(float(np.percentile(rel_all, 50))), "p90": round(float(np.percentile(rel_all, 90))),
                      "classes": {c: round(float(((rel_all >= lo) & (rel_all < hi)).mean()), 3) for c, lo, hi in CLASSES}},
           "regions": {"sizeKm": REGION_M / 1000, "blocks": int(block_rel.size),
                       "log10SpreadP10P90": round(float(np.percentile(np.log10(np.maximum(block_rel, 1)), 90)
                                                        - np.percentile(np.log10(np.maximum(block_rel, 1)), 10)), 2),
                       "landShareByClass": {c: round(float(block_land[(block_rel >= lo) & (block_rel < hi)].sum() / block_land.sum()), 3)
                                            for c, lo, hi in CLASSES}},
           "slope": {"p50": round(float(np.percentile(slope_all, 50)), 3), "p90": round(float(np.percentile(slope_all, 90)), 3),
                     "over0.5": round(float((slope_all > 0.5).mean()), 3)}}
    rise = np.concatenate(rises)
    deep = rise[:, 7] > 20.0
    rd = rise[deep]
    if rd.shape[0] == 0:
        out["valleys"] = {"qMin": q_min, "riverCells": int(rise.shape[0]), "withRelief20m": 0}
        return out
    flat = rd[:, 1] / rd[:, 7]
    tenth = rd >= 0.1 * rd[:, 7:8]
    first = np.argmax(tenth, axis=1)   # index k-1 of the first cell past a tenth
    out["valleys"] = {"qMin": q_min, "riverCells": int(rise.shape[0]), "withRelief20m": int(deep.sum()),
                      "rise8M_p50": round(float(np.median(rd[:, 7]))),
                      "flatness_p25_p50_p75": [round(float(x), 2) for x in np.percentile(flat, [25, 50, 75])],
                      "share_V(0.18-0.35)": round(float(((flat >= 0.18) & (flat < 0.35)).mean()), 3),
                      "share_flatFloor(<0.1)": round(float((flat < 0.1).mean()), 3),
                      "floorWidthM_p50": round(float(np.median(2 * (first + 0.5) * dx)))}
    return out


if __name__ == "__main__":
    for d in sys.argv[1:]:
        print(json.dumps(report(d), indent=1))
