"""Closed hollows of the drawn ground: a level's heights upsampled with the game's interpolating cubic spline,
filled, and the hollows deeper than a few metres counted on land away from the level's own lakes. A level whose
valleys stay open on the drawn ground has few; dams where a channel steps diagonally past two higher corner cells
show up as hollows strung along the valleys. Also the terrain's character (slope and relief) for comparison.

  python drawn_pits.py LEVEL_DIR [LEVEL_DIR ...] [--up 4] [--faces 0,1,2,3,4,5] [--path cubic|game|keys]

--path: how the level's cells become the drawn surface. cubic (default): an interpolating cubic of the cells.
game: as the game draws an ORACLE_NODES=2 export, nodes at twice the cells bilinear from them, then the
interpolating spline through the nodes. keys: the same with the nodes from Keys' cubic held within the nearest four
cells (exportAtlas ORACLE_NODE_INTERP=keys). Face edges are clamped (each face alone).
Also: axis share, the share of slopes > 5 % whose direction lies within 7.5 degrees of a grid axis (1/6 when
directions are even; a staircase of cells raises it).
"""
from __future__ import annotations

import argparse
import ctypes as C
import json
import os
import subprocess

import numpy as np
from scipy import ndimage

HERE = os.path.dirname(os.path.abspath(__file__))


def _lib():
    so = os.path.join(HERE, "libpfill.dylib")
    src = os.path.join(HERE, "pfill.c")
    if not os.path.exists(so) or os.path.getmtime(so) < os.path.getmtime(src):
        subprocess.check_call(["clang", "-O3", "-shared", "-fPIC", "-o", so, src])
    lib = C.CDLL(so)
    f32 = np.ctypeslib.ndpointer(np.float32, flags="C_CONTIGUOUS")
    lib.pfill.argtypes = [C.c_int32, C.c_int32, f32, np.ctypeslib.ndpointer(np.uint8, flags="C_CONTIGUOUS"), f32]
    return lib


LIB = _lib()


def _keys(t):
    t = np.abs(t)
    return np.where(t < 1, 1.5 * t ** 3 - 2.5 * t ** 2 + 1, np.where(t < 2, -0.5 * t ** 3 + 2.5 * t ** 2 - 4 * t + 2, 0.0))


def _nodes(c, path):
    """Nodes at twice the cells (node k at cell coordinate k / 2 - 0.5... as exportAtlas: node k at k / 2N)."""
    n = c.shape[0]
    cc = np.arange(2 * n + 1) / 2.0 - 0.5
    i = np.floor(cc).astype(int)
    fr = cc - i
    if path == "game":
        i0, i1 = np.clip(i, 0, n - 1), np.clip(i + 1, 0, n - 1)
        r = c[:, i0] * (1 - fr) + c[:, i1] * fr
        return r[i0] * (1 - fr)[:, None] + r[i1] * fr[:, None]
    W = np.stack([_keys(fr + 1), _keys(fr), _keys(fr - 1), _keys(fr - 2)], 1)
    idx = np.clip(np.stack([i - 1, i, i + 1, i + 2], 1), 0, n - 1)
    r = np.einsum("rjk,jk->rj", c[:, idx], W)
    v = np.einsum("jkc,jk->jc", r[idx], W)
    i0, i1 = np.clip(i, 0, n - 1), np.clip(i + 1, 0, n - 1)
    q = [c[np.ix_(a, b)] for a in (i0, i1) for b in (i0, i1)]
    return np.clip(v, np.minimum.reduce(q), np.maximum.reduce(q))


def drawn(c, up, path):
    if path == "cubic":
        return ndimage.zoom(c, up, order=3, mode="nearest", prefilter=True)
    nodes = _nodes(c, path)
    n = c.shape[0]
    # sample k (of n * up) at node coordinate 2 * (k + 0.5) / up (the cell's sample centres, as zoom places them)
    x = 2.0 * (np.arange(n * up) + 0.5) / up
    coef = ndimage.spline_filter(nodes, order=3, mode="nearest")
    out = np.empty((n * up, n * up))
    for r0 in range(0, n * up, 512):
        yy, xx = np.meshgrid(x[r0:r0 + 512], x, indexing="ij")
        out[r0:r0 + 512] = ndimage.map_coordinates(coef, [yy, xx], order=3, prefilter=False, mode="nearest")
    return out


def measure(level, up=4, faces=range(6), path="cubic"):
    meta = json.load(open(os.path.join(level, "meta.json")))
    N, R, sea = meta["N"], meta["radius"], meta["sea_level"]
    h = np.load(os.path.join(level, "h.npy"), mmap_mode="r").reshape(6, N, N)
    ocean = np.load(os.path.join(level, "ocean.npy"), mmap_mode="r").reshape(6, N, N)
    lake = np.load(os.path.join(level, "lake_depth.npy"), mmap_mode="r").reshape(6, N, N)
    cell = (np.pi / 2) * R / N / up
    tot = {"axis": [0, 0], "land_km2": 0.0, "hollows": {2: 0, 5: 0, 20: 0}, "volume_km3": 0.0, "slopes": [], "relief": []}
    for f in faces:
        z = drawn(np.asarray(h[f], np.float64), up, path).astype(np.float32)
        oc = np.repeat(np.repeat(np.asarray(ocean[f]) > 0, up, 0), up, 1)
        lk = np.repeat(np.repeat(np.asarray(lake[f]) > 0, up, 0), up, 1)
        lk = ndimage.binary_dilation(lk, iterations=2 * up)
        outlet = (oc | (z < sea)).astype(np.uint8)
        fill = np.empty_like(z)
        LIB.pfill(z.shape[1], z.shape[0], np.ascontiguousarray(z), np.ascontiguousarray(outlet), fill)
        dep = fill - z
        land = ~oc
        tot["land_km2"] += land.sum() * cell * cell / 1e6
        wet = (dep > 0.05) & land
        lab, nb = ndimage.label(wet, structure=np.ones((3, 3)))
        if nb:
            mx = ndimage.maximum(dep, lab, index=np.arange(1, nb + 1))
            onlake = ndimage.maximum(lk, lab, index=np.arange(1, nb + 1)) > 0
            for t in tot["hollows"]:
                tot["hollows"][t] += int(((mx > t) & ~onlake).sum())
            vol = ndimage.sum(dep, lab, index=np.arange(1, nb + 1))
            tot["volume_km3"] += float(vol[~onlake].sum()) * cell * cell / 1e9
        gy, gx = np.gradient(z, cell)
        s = np.hypot(gx, gy)[land]
        st = land & (np.hypot(gx, gy) > 0.05)
        ang = np.degrees(np.arctan2(gy[st], gx[st])) % 90.0
        tot["axis"][0] += int(((ang < 7.5) | (ang > 82.5)).sum()); tot["axis"][1] += int(st.sum())
        tot["slopes"].append(s[:: 97])
        hb = np.asarray(h[f])
        k = 5     # 1 km relief windows at the level's own cells
        rel = ndimage.maximum_filter(hb, k) - ndimage.minimum_filter(hb, k)
        tot["relief"].append(rel[np.asarray(ocean[f]) == 0][:: 13])
    s = np.concatenate(tot["slopes"])
    rel = np.concatenate(tot["relief"])
    per = 1000.0 / tot["land_km2"]
    print(f"{os.path.basename(level.rstrip('/'))} [{path}]: land {tot['land_km2']:.0f} km2; hollows off the lakes per 1000 km2: "
          + ", ".join(f">{t} m {v * per:.2f}" for t, v in tot["hollows"].items())
          + f"; hollow volume {tot['volume_km3']:.2f} km3")
    print("   slope pct (p10 p50 p90 p99): " + " ".join(f"{np.percentile(s, p):.3f}" for p in (10, 50, 90, 99))
          + f"; flat (<2 %) {np.mean(s < 0.02):.1%}, steep (>35 %) {np.mean(s > 0.35):.1%}"
          + "; relief in ~1 km (p10 p50 p90) " + " ".join(f"{np.percentile(rel, p):.0f}" for p in (10, 50, 90))
          + f"; axis share {tot['axis'][0] / max(tot['axis'][1], 1):.3f}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("levels", nargs="+")
    ap.add_argument("--up", type=int, default=4)
    ap.add_argument("--faces", default="0,1,2,3,4,5")
    ap.add_argument("--path", default="cubic", choices=["cubic", "game", "keys"])
    a = ap.parse_args()
    for lv in a.levels:
        measure(lv, a.up, [int(x) for x in a.faces.split(",")], a.path)


if __name__ == "__main__":
    main()
