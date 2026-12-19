"""Statistics of a height grid, to compare the ground the game draws with the oracle's finer levels.

    stats(h, dx) -> dict:
      slope_p10/p50/p90   slope (m/m) quantiles, central differences
      flat_share          share of cells under 4 % slope; steep_share over 35 %
      band_<a>-<b>m       log10 power of the height spectrum between wavelengths a and b (m), per cell
      lap_std             std of the Laplacian (1/m): how sharp ridges and valley floors are
      lap_skew            skewness of the Laplacian: > 0 sharp valleys and rounded crests (V), < 0 the reverse (U, bowls)
      across_share        of the detail's (under detail_m, default 400 m) gradient power on sloping ground, the share
                          across the slope (0.5 isotropic; gullies and spurs running down the slope push it up)
      axis_share          of the gradient power at 150 m - 1.5 km, the share within 15 degrees of the grid's axes (1/3
                          isotropic): valleys and ridges drawn along the grid of a coarser level
      channel_km_km2      channel length per km^2: D8 accumulation over channel_area_m2 (default 0.05 km^2)
      pits_per_km2        closed depressions deeper than 0.5 m (priority-flood fill) per km^2
      pit_area_share      share of cells in such depressions

    python terrain_stats.py A.npy|A.f32 DX [B ...]   (a .f32 needs a sibling window.json for its shape)
"""
from __future__ import annotations

import heapq
import json
import os
import sys

import numpy as np


def _fill(h):
    """Priority-flood depression filling (Barnes 2014), edges as outlets. Returns the filled surface."""
    ny, nx = h.shape
    filled = np.full_like(h, np.inf)
    seen = np.zeros(h.shape, bool)
    heap = []
    for j in range(ny):
        for i in (0, nx - 1):
            heapq.heappush(heap, (h[j, i], j, i)); seen[j, i] = True
    for i in range(1, nx - 1):
        for j in (0, ny - 1):
            heapq.heappush(heap, (h[j, i], j, i)); seen[j, i] = True
    while heap:
        z, j, i = heapq.heappop(heap)
        filled[j, i] = z
        for dj, di in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            a, b = j + dj, i + di
            if 0 <= a < ny and 0 <= b < nx and not seen[a, b]:
                seen[a, b] = True
                heapq.heappush(heap, (max(h[a, b], z), a, b))
    return filled


def _accumulate(f, dx):
    """D8 flow accumulation (m^2) on a filled surface (flats routed by an epsilon tilt toward the fill order)."""
    ny, nx = f.shape
    # a tiny tilt breaks ties on flats so every cell has a receiver
    g = f + np.random.default_rng(0).random(f.shape) * 1e-6
    order = np.argsort(g, axis=None)[::-1]
    acc = np.full(ny * nx, dx * dx)
    gf = g.ravel()
    offs = [(1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0), (1, 1, 2 ** 0.5), (1, -1, 2 ** 0.5), (-1, 1, 2 ** 0.5), (-1, -1, 2 ** 0.5)]
    for c in order:
        j, i = divmod(int(c), nx)
        best, bd = -1, 0.0
        for dj, di, dist in offs:
            a, b = j + dj, i + di
            if 0 <= a < ny and 0 <= b < nx:
                d = (gf[c] - gf[a * nx + b]) / dist
                if d > bd:
                    bd, best = d, a * nx + b
        if best >= 0:
            acc[best] += acc[c]
    return acc.reshape(ny, nx)


def stats(h, dx, channel_area_m2=5e4, bands=None, detail_m=400.0):
    h = np.asarray(h, dtype=np.float64)
    ny, nx = h.shape
    gy, gx = np.gradient(h, dx)
    s = np.hypot(gx, gy)
    out = {
        "cells": int(h.size), "dx_m": float(dx),
        "slope_p10": float(np.quantile(s, 0.1)), "slope_p50": float(np.quantile(s, 0.5)), "slope_p90": float(np.quantile(s, 0.9)),
        "flat_share": float((s < 0.04).mean()), "steep_share": float((s > 0.35).mean()),
        "relief_std_m": float(h.std()),
    }
    lap = (np.roll(h, 1, 0) + np.roll(h, -1, 0) + np.roll(h, 1, 1) + np.roll(h, -1, 1) - 4 * h)[1:-1, 1:-1] / dx ** 2
    out["lap_std"] = float(lap.std())
    lc = lap - lap.mean()
    out["lap_skew"] = float((lc ** 3).mean() / max(lc.std(), 1e-30) ** 3)
    from scipy import ndimage
    sm = ndimage.gaussian_filter(h, detail_m / dx / 2.0, mode="nearest")
    cy, cx = np.gradient(sm, dx)
    cs = np.hypot(cy, cx)
    dy, dxg = np.gradient(h - sm, dx)
    ok = cs > 0.05
    if ok.sum() > 100:
        ux, uy = cx[ok] / cs[ok], cy[ok] / cs[ok]
        along = dxg[ok] * ux + dy[ok] * uy
        across = -dxg[ok] * uy + dy[ok] * ux
        out["across_share"] = float((across ** 2).sum() / max((across ** 2 + along ** 2).sum(), 1e-30))
    else:
        out["across_share"] = float("nan")
    bp = ndimage.gaussian_filter(h, 75 / dx / 2.0, mode="nearest") - ndimage.gaussian_filter(h, 750 / dx / 2.0, mode="nearest")
    by, bx = np.gradient(bp, dx)
    ang = np.mod(np.arctan2(by, bx), np.pi / 2)          # 0 .. 90 degrees: distance to the nearest axis
    near = np.minimum(ang, np.pi / 2 - ang) < np.radians(15)
    pw = bx ** 2 + by ** 2
    out["axis_share"] = float(pw[near].sum() / max(pw.sum(), 1e-30))
    # spectrum: detrended, Hann window, radially averaged
    yy, xx = np.mgrid[0:ny, 0:nx]
    A = np.c_[xx.ravel(), yy.ravel(), np.ones(h.size)]
    coef, *_ = np.linalg.lstsq(A, h.ravel(), rcond=None)
    d = h - (A @ coef).reshape(ny, nx)
    w = np.outer(np.hanning(ny), np.hanning(nx))
    P = np.abs(np.fft.fft2(d * w)) ** 2 / (w ** 2).sum()
    fy = np.fft.fftfreq(ny, dx)[:, None]; fx = np.fft.fftfreq(nx, dx)[None, :]
    k = np.hypot(fy, fx)
    bands = bands or [(2 * dx, 4 * dx), (4 * dx, 8 * dx), (8 * dx, 16 * dx), (16 * dx, 32 * dx), (32 * dx, 64 * dx)]
    for a, b in bands:
        m = (k >= 1 / b) & (k < 1 / a)
        if m.any():
            out[f"band_{int(round(a))}-{int(round(b))}m"] = float(np.log10(P[m].mean() + 1e-30))
    f = _fill(h)
    depth = f - h
    pit = depth > 0.5
    lab, npit = ndimage.label(pit, structure=np.ones((3, 3)))
    area_km2 = h.size * dx * dx / 1e6
    out["pits_per_km2"] = float(npit / area_km2)
    out["pit_area_share"] = float(pit.mean())
    acc = _accumulate(f, dx)
    ch = acc >= channel_area_m2
    out["channel_km_km2"] = float(ch.sum() * dx / 1000 / area_km2)
    return out


def load(path):
    if path.endswith(".npy"):
        return np.load(path)
    win = json.load(open(os.path.join(os.path.dirname(path), "window.json")))
    n = win.get("n") or (win.get("cells", win.get("nx")) + 1)
    return np.fromfile(path, dtype=np.float32).reshape(-1, int(round(np.sqrt(os.path.getsize(path) / 4))))


if __name__ == "__main__":
    dx = float(sys.argv[2])
    for p in [sys.argv[1]] + sys.argv[3:]:
        print(p, json.dumps({k: round(v, 4) if isinstance(v, float) else v for k, v in stats(load(p), dx).items()}))
