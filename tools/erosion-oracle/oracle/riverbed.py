"""Riverbed level: channels at 4 m, cut into the finest erosion level (16 m) along its river network.

Rivers at 16 m are one to three cells wide, so their beds cannot be resolved by the erosion model. This level
draws them from hydraulic geometry instead, deterministically from the 16 m level's outputs:
    centreline   the 16 m river path, smoothed (Chaikin) and resampled every 2 m
    width/depth  W = a Q^b, D = c Q^d from discharge (today's climate)
    surface      water surface non-increasing downstream (rivers.extract), lakes at their level
    section      bed = surface - D (1 - |2r/W|^p) inside the channel; banks blended back to the terrain
The terrain is only lowered inside the channel and its banks, never raised.
"""
from __future__ import annotations

import numpy as np
from scipy.spatial import cKDTree


def chaikin(pts, iters=3):
    p = np.asarray(pts, np.float64)
    for _ in range(iters):
        if len(p) < 3:
            return p
        q = 0.75 * p[:-1] + 0.25 * p[1:]
        r = 0.25 * p[:-1] + 0.75 * p[1:]
        mid = np.empty((2 * (len(p) - 1), p.shape[1]))
        mid[0::2] = q
        mid[1::2] = r
        p = np.vstack([p[:1], mid, p[-1:]])
    return p


def resample(pts, attrs, step):
    seg = np.linalg.norm(np.diff(pts[:, :2], axis=0), axis=1)
    s = np.concatenate([[0.0], np.cumsum(seg)])
    if s[-1] <= 0:
        return pts[:1], attrs[:1]
    t = np.arange(0.0, s[-1] + 1e-9, step)
    out = np.stack([np.interp(t, s, pts[:, k]) for k in range(pts.shape[1])], axis=1)
    at = np.stack([np.interp(t, s, attrs[:, k]) for k in range(attrs.shape[1])], axis=1)
    return out, at


def centrelines(net, to_plane, step=2.0, smooth_iters=3):
    """Smoothed, resampled centreline samples of all reaches.
    to_plane: maps xyz (n, 3) to plane metres (n, 2) of the target grid.
    Returns points (m, 2) and attributes (m, 4): surface, width, depth, Q."""
    pts_all, att_all = [], []
    off = net["offsets"]
    xy = to_plane(net["xyz"].astype(np.float64))
    att = np.stack([net["surface"], net["width"], net["depth"], net["Q_m3s"]], axis=1).astype(np.float64)
    for k in range(len(off) - 1):
        a, b = off[k], off[k + 1]
        if b - a < 2:
            continue
        p = np.concatenate([xy[a:b], att[a:b]], axis=1)
        p = chaikin(p, smooth_iters)
        q, at = resample(p[:, :2], p[:, 2:], step)
        # the water surface must not rise downstream after smoothing
        at[:, 0] = np.minimum.accumulate(at[:, 0])
        pts_all.append(q)
        att_all.append(at)
    if not pts_all:
        return np.zeros((0, 2)), np.zeros((0, 4))
    return np.vstack(pts_all), np.vstack(att_all)


def carve(h, X, Y, pts, att, bank_factor=1.5, shape_p=2.5, min_width=1.5):
    """Lower terrain h (grid with cell-centre plane coords X, Y) along centreline samples.
    Returns carved heights, water surface (nan where dry) and channel mask."""
    hc = h.copy()
    water = np.full(h.shape, np.nan)
    chan = np.zeros(h.shape, bool)
    if len(pts) == 0:
        return hc, water, chan
    W = np.maximum(att[:, 1], min_width)
    reach = W / 2 * (1 + 2 * bank_factor)
    tree = cKDTree(pts)
    cells = np.stack([X.reshape(-1), Y.reshape(-1)], axis=1)
    rmax = float(reach.max())
    dist, idx = tree.query(cells, k=8, distance_upper_bound=rmax)
    flat = hc.reshape(-1)
    wflat = water.reshape(-1)
    cflat = chan.reshape(-1)
    best_bed = np.full(flat.shape, np.inf)
    best_ws = np.full(flat.shape, np.nan)
    for k in range(dist.shape[1]):
        d = dist[:, k]
        ok = np.isfinite(d)
        if not ok.any():
            continue
        j = idx[ok, k]
        dd = d[ok]
        ws, w, dep = att[j, 0], np.maximum(att[j, 1], min_width), att[j, 2]
        half = w / 2
        r = dd / half
        # channel section
        inside = r < 1.0
        bed = np.where(inside, ws - dep * (1 - np.clip(r, 0, 1) ** shape_p), np.inf)
        # bank: from the water's edge (surface) back up to the terrain over bank_factor * W
        bank_r = (dd - half) / (bank_factor * w)
        t = np.clip(bank_r, 0, 1)
        sm = t * t * (3 - 2 * t)
        bank_h = ws + 0.15 + sm * 50.0   # limit only near the edge; 50 m/unit fades out quickly
        lim = np.where(inside, bed, np.where(bank_r < 1, bank_h, np.inf))
        sel = np.nonzero(ok)[0]
        better = lim < best_bed[sel]
        best_bed[sel[better]] = lim[better]
        wet = inside & (np.isnan(best_ws[sel]) | (ws < best_ws[sel]))
        best_ws[sel[wet]] = ws[wet]
    lower = best_bed < flat
    flat[lower] = best_bed[lower]
    wet = np.isfinite(best_ws) & (best_ws > flat + 0.02)
    wflat[wet] = best_ws[wet]
    cflat[wet] = True
    return hc, water, chan
