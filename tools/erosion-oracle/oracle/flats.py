"""How wide the flat land of a whole-planet level is, in metres on the sphere (the owner's limit: flats at most
10-15 km across on warm ground; cold ground may have bigger ones, as under an ice sheet).

  python -m oracle.flats LEVEL_DIR [LEVEL_DIR ...]
  env: FLAT (slope threshold, m/m, default 0.04), CLOSE_M (closing, m, default 400), WARM (1: centres on land at
       0 °C or warmer; 0: colder; unset: all), TOP (how many of the widest discs to list, default 6)

- Flat: ice-free land (not ocean, above sea level, ice flux under 1e3) whose slope is under FLAT, after a binary
  closing of about CLOSE_M (a channel or a single steeper cell does not break a plain), cut back to land.
- Slope: from the gnomonic face metric (a cell is 2R/N across at a face centre and about 0.94 R/N at a corner, not
  the mean pi R / 2N), on heights smoothed 3 x 3 (N >= 512) and padded across face edges from the neighbours.
- Width: for every flat cell, the distance on the sphere to the nearest cell that is not flat (non-flat land, sea or
  ice), across face edges. Twice the largest is the widest flat disc. It is centre to centre: about one cell either
  way.
- Shares are of land area (cells weighted by their area on the sphere).
- WARM picks the disc's centre by the mean temperature there; the disc itself may reach colder ground.
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np
from scipy import ndimage
from scipy.spatial import cKDTree

from . import sphere

WIDTHS_KM = (5, 10, 15, 20, 30)


def metric_slope(h, N, R, smooth=None):
    """Slope magnitude (m/m) of a planet field h (6, N, N) on the gnomonic grid, with neighbour faces' heights across
    the edges. ds^2 = R^2 [(1 + y^2) dx^2 - 2 x y dx dy + (1 + x^2) dy^2] / (1 + x^2 + y^2)^2."""
    pad = 2
    h = np.asarray(h, np.float64).reshape(6, N, N)
    hp = sphere.pad_faces(h, N, pad)
    # the border at its own points of this face's (extended) plane, bilinear on the neighbour: the nearest
    # neighbour cell is up to half a cell off, which would put a step into the gradient at every face edge
    k = np.arange(-pad, N + pad)
    X, Y = np.meshgrid((k + 0.5) / N * 2 - 1, (k + 0.5) / N * 2 - 1)
    border = np.ones(X.shape, bool)
    border[pad:pad + N, pad:pad + N] = False
    sample = sphere.FaceSampler(h, N)
    for f in range(6):
        hp[f][border] = sample(sphere.direction(f, X[border], Y[border]))
    if smooth is None:
        smooth = N >= 512
    if smooth:
        hp = ndimage.uniform_filter(hp, size=(1, 3, 3))
    gj, gi = np.gradient(hp, axis=(1, 2))
    gi, gj = gi[:, pad:-pad, pad:-pad], gj[:, pad:-pad, pad:-pad]
    x, y = sphere.face_centres(N)
    step = 2.0 / N
    q = (1 + x * x) * gi * gi + 2 * x * y * gi * gj + (1 + y * y) * gj * gj
    return np.sqrt((1 + x * x + y * y) * np.maximum(q, 0.0)) / (R * step)


def flat_mask(h, land, N, R, flat=0.04, close_m=400.0):
    """Land under the slope threshold, closed by about close_m across face edges, cut back to land."""
    f = (metric_slope(h, N, R) < flat) & land
    k = max(1, int(round(close_m / (np.pi / 2 * R / N))))
    pad = k + 1
    fp = sphere.pad_faces(f.astype(np.uint8), N, pad).astype(bool)
    fp = np.stack([ndimage.binary_closing(fp[i], iterations=k) for i in range(6)])
    return fp[:, pad:-pad, pad:-pad] & land


def flat_width(flat, N, R):
    """Distance (m) from each flat cell to the nearest cell that is not flat, on the sphere and across face edges
    (0 off the flats)."""
    flat = flat.reshape(6, N, N)
    # the nearest non-flat cell of a flat one borders the flats: non-flat cells next to a flat one, faces padded
    fp = sphere.pad_faces(flat.astype(np.uint8), N, 1).astype(bool)
    near = np.stack([ndimage.binary_dilation(fp[i], structure=np.ones((3, 3), bool)) for i in range(6)])
    edge = (near[:, 1:-1, 1:-1] & ~flat).reshape(-1)
    xyz = sphere.planet_xyz(N, R)
    out = np.zeros(6 * N * N)
    cells = flat.reshape(-1)
    if not cells.any():
        return out.reshape(6, N, N)
    if not edge.any():
        out[cells] = np.pi * R
        return out.reshape(6, N, N)
    chord, _ = cKDTree(xyz[edge]).query(xyz[cells], k=1)
    out[cells] = 2 * R * np.arcsin(np.minimum(chord / (2 * R), 1.0))
    return out.reshape(6, N, N)


def measure(d, flat=0.04, close_m=400.0, warm=None, top=6):
    m = json.load(open(os.path.join(d, 'meta.json')))
    N, R = m['N'], m['radius']
    load = lambda n: np.load(os.path.join(d, n)).reshape(6, N, N)
    h, ocean = load('h.npy'), load('ocean.npy')
    land = (ocean == 0) & (h > m['sea_level'])
    free = land & (load('ice_flux.npy') < 1e3) if os.path.exists(os.path.join(d, 'ice_flux.npy')) else land
    fl = flat_mask(h, free, N, R, flat, close_m)
    width = flat_width(fl, N, R)
    pick = free
    if warm is not None:
        t = load('temp.npy')
        pick = free & ((t >= 0.0) if warm else (t < 0.0))
    area = sphere.planet_area(N, R).reshape(6, N, N)
    A = area[pick].sum()
    out = {'land_km2': int(A / 1e6), 'flat': round(float(area[fl & pick].sum() / A), 3)}
    for w in WIDTHS_KM:
        out[f'>{w}km'] = round(float(area[(width > w * 500.0) & pick].sum() / A), 4)
    out['widest_km'] = round(float(2 * width[pick].max() / 1000.0), 1) if pick.any() else 0.0
    # the widest discs, each at least three of its radii from a wider one
    xyz = sphere.planet_xyz(N, R)
    e = np.where(pick, width, 0.0).reshape(-1)
    order = np.argsort(-e)
    found = []
    for idx in order:
        if len(found) >= top or e[idx] <= 0:
            break
        p = xyz[idx]
        if any(np.linalg.norm(p - q) < 3 * max(r, e[idx]) for q, r in found):
            continue
        found.append((p, e[idx]))
    hs = h.reshape(-1)
    out_top = []
    for p, r in found:
        k = int(np.argmin(np.einsum('ij,ij->i', xyz - p, xyz - p)))
        out_top.append({'km': round(2 * r / 1000.0, 1), 'at': [round(float(v)) for v in p],
                        'lat': round(float(np.degrees(np.arcsin(p[1] / R)))), 'h': round(float(hs[k]))})
    return out, out_top


def main(argv):
    env = os.environ
    flat, close_m = float(env.get('FLAT', 0.04)), float(env.get('CLOSE_M', 400.0))
    warm = None if env.get('WARM') is None else env.get('WARM') == '1'
    top = int(env.get('TOP', 6))
    for d in argv:
        out, widest = measure(d, flat, close_m, warm, top)
        print(os.path.basename(os.path.normpath(d)), json.dumps(out))
        print('   ', '; '.join(f"{t['km']}km@({t['at'][0]},{t['at'][1]},{t['at'][2]}) lat {t['lat']} h {t['h']}"
                               for t in widest))


if __name__ == '__main__':
    main(sys.argv[1:])
