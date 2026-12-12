"""Review board for one site: the same place at every level, plus ground views from the finest level.

  python review_site.py --site-dir DATA/sites/alpine --out DATA/review/alpine
"""
from __future__ import annotations

import argparse
import json
import os

import numpy as np
from PIL import Image

from oracle import levels, render, sphere, view

R = levels.R_PLANET


def load_level(d, centre_dir=None):
    """A window level, or a whole-planet level (the face that holds centre_dir, as a face-sized region)."""
    meta = json.load(open(os.path.join(d, "meta.json")))
    if "region" in meta:
        reg = levels.Region(**meta["region"])
        ld = lambda k: np.load(os.path.join(d, k + ".npy")).reshape(reg.ny, reg.nx)
        return meta, reg, ld
    N = meta["N"]
    f, _, _ = sphere.dir_to_face_xy(np.asarray(centre_dir, np.float64).reshape(1, 3))
    face = int(np.asarray(f).reshape(-1)[0])
    reg = levels.Region(face, N, 0, 0, N, N, 0)
    ld = lambda k: np.load(os.path.join(d, k + ".npy"), mmap_mode="r")[face * N * N:(face + 1) * N * N].reshape(N, N)
    return meta, reg, ld


def crop_same_area(reg, centre_dir, half_m):
    """Index window of `reg` covering +-half_m around a direction."""
    fi, fj = reg.frac_index(centre_dir.reshape(1, 3))
    dx = levels.face_dx(reg.N)
    k = int(round(half_m / dx))
    ci, cj = int(round(fi[0])), int(round(fj[0]))
    return slice(max(cj - k, 0), cj + k), slice(max(ci - k, 0), ci + k)


def hierarchy_strip(site_dir, half_m=3000, size=360, planet_l1=None):
    lv = [L for L in (1, 2, 3) if os.path.exists(os.path.join(site_dir, f"L{L}", "meta.json"))]
    meta3, reg3, _ = load_level(os.path.join(site_dir, f"L{lv[-1]}"))
    cx, cy = reg3.xy()
    c = sphere.direction(reg3.face, cx[reg3.ny // 2, reg3.nx // 2], cy[reg3.ny // 2, reg3.nx // 2])
    dirs = {L: os.path.join(site_dir, f"L{L}") for L in lv}
    if 1 not in dirs and planet_l1 and os.path.exists(os.path.join(planet_l1, "meta.json")):
        dirs[1] = planet_l1
    imgs = []
    for L in sorted(dirs):
        meta, reg, ld = load_level(dirs[L], c)
        sl = crop_same_area(reg, c, half_m)
        dx = levels.face_dx(reg.N)
        h = ld("h")[sl]
        has_sea = "region" in meta or os.path.exists(os.path.join(dirs[L], "ocean.npy"))
        ocean = ld("ocean")[sl].astype(bool) if has_sea else (ld("h_game")[sl] <= levels.SEA)
        im = render.render(h, dx, ocean=ocean, lake_depth=ld("lake_depth")[sl],
                           river_q=ld("Q_m3s")[sl], river_q_min=0.3, river_q_max=100, alluvium=ld("alluvium")[sl])
        im = im.resize((size, size), Image.BICUBIC if L < 3 else Image.LANCZOS)
        imgs.append(render.label(im, f"L{L} {dx:.0f} m"))
    l4 = os.path.join(site_dir, "L4")
    if os.path.exists(os.path.join(l4, "meta.json")):
        m4 = json.load(open(os.path.join(l4, "meta.json")))
        reg4 = levels.Region(**m4["region"])
        h4 = np.load(os.path.join(l4, "h.npy"))
        wd = np.load(os.path.join(l4, "water_depth.npy"))
        sl = crop_same_area(reg4, c, half_m)
        dx4 = levels.face_dx(reg4.N)
        im = render.render(h4[sl], dx4, lake_depth=np.where(wd[sl] > 0.05, 1.0, 0.0))
        imgs.append(render.label(im.resize((size, size), Image.LANCZOS), f"L4 {dx4:.0f} m riverbeds"))
    return render.grid(imgs, len(imgs))


def ground_views(level_dir, n_views=3, width=960, height=480):
    meta, reg, ld = load_level(level_dir)
    h = ld("h").astype(np.float64)
    q = ld("Q_m3s")
    wd = ld("lake_depth").astype(np.float64)
    al = ld("alluvium").astype(np.float64)
    width_r = ld("river_width")
    dx = levels.face_dx(reg.N)
    # rivers shown as shallow water strips one cell wide at this resolution
    wd = np.maximum(wd, np.where(width_r > 0, 0.3, 0.0))
    core = reg.core_mask()
    rng = np.random.default_rng(1)
    river = core & (q > 0.5)
    imgs = []
    if river.any():
        ys, xs = np.nonzero(river)
        order = np.argsort(q[river])
        picks = [order[int(len(order) * f)] for f in (0.35, 0.7, 0.92)][:n_views]
        for k, p in enumerate(picks):
            y0, x0 = ys[p], xs[p]
            # look across the larger relief: heading to the highest point within 3 km
            r = int(3000 / dx)
            sy = slice(max(y0 - r, 0), y0 + r)
            sx = slice(max(x0 - r, 0), x0 + r)
            sub = h[sy, sx]
            jy, jx = np.unravel_index(np.argmax(sub), sub.shape)
            heading = np.degrees(np.arctan2(jy + sy.start - y0, jx + sx.start - x0)) + rng.uniform(-25, 25)
            # step back from the river so it is in view
            bx = x0 - np.cos(np.radians(heading)) * 300 / dx
            by = y0 - np.sin(np.radians(heading)) * 300 / dx
            im = view.perspective(h, dx, (bx, by), 60 + 40 * k, heading, pitch=-0.05, water_depth=wd, alluvium=al,
                                  width=width, height=height, far=12000)
            imgs.append(im)
    return imgs


def riverbed_views(l4_dir, n_views=3, width=960, height=480):
    """Ground views at 4 m from inside the larger rivers: the camera follows the river vectors (rivers_L3.npz,
    nodes ordered downstream), eye 3 m above the water, looking ~150 m down the reach."""
    if not os.path.exists(os.path.join(l4_dir, "meta.json")):
        return []
    m4 = json.load(open(os.path.join(l4_dir, "meta.json")))
    reg4 = levels.Region(**m4["region"])
    dx = levels.face_dx(reg4.N)
    h = np.load(os.path.join(l4_dir, "h.npy")).astype(np.float64).reshape(reg4.ny, reg4.nx)
    wd = np.load(os.path.join(l4_dir, "water_depth.npy")).astype(np.float64).reshape(reg4.ny, reg4.nx)
    net = np.load(os.path.join(l4_dir, "rivers_L3.npz"))
    off, xyz, Q = net["offsets"], net["xyz"].astype(np.float64), net["Q_m3s"]
    fi, fj = reg4.frac_index(xyz / np.linalg.norm(xyz, axis=1, keepdims=True))
    margin = 80
    cands = []
    for k in range(len(off) - 1):
        a, b = int(off[k]), int(off[k + 1])
        if b - a < 3:
            continue
        seg = np.hypot(np.diff(fi[a:b]), np.diff(fj[a:b])) * dx
        s = np.concatenate([[0.0], np.cumsum(seg)])
        if s[-1] < 250:
            continue
        p0 = a + int(np.searchsorted(s, 0.2 * s[-1]))
        p1 = a + int(np.searchsorted(s, min(s[p0 - a] + 150.0, s[-1])))
        p1 = min(p1, b - 1)
        inside = all(margin < v < lim - margin for v, lim in ((fi[p0], reg4.nx), (fj[p0], reg4.ny)))
        if inside and p1 > p0:
            cands.append((float(Q[a:b].mean()), p0, p1))
    cands.sort(reverse=True)
    picks = []
    for q, p0, p1 in cands:
        if all(np.hypot(fi[p0] - fi[o], fj[p0] - fj[o]) * dx > 1200 for o, _ in picks):
            picks.append((p0, p1))
        if len(picks) >= n_views:
            break
    imgs = []
    for p0, p1 in picks:
        heading = np.degrees(np.arctan2(fj[p1] - fj[p0], fi[p1] - fi[p0]))
        imgs.append(view.perspective(h, dx, (float(fi[p0]), float(fj[p0])), 3.0, heading, pitch=-0.08,
                                     water_depth=wd, width=width, height=height, far=4000))
    return imgs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--planet-l1", default=None, help="whole-planet L1, shown when the site has no L1 window")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    hierarchy_strip(args.site_dir, planet_l1=args.planet_l1).save(os.path.join(args.out, "hierarchy.png"))
    finest = max(L for L in (1, 2, 3) if os.path.exists(os.path.join(args.site_dir, f"L{L}", "meta.json")))
    for k, im in enumerate(ground_views(os.path.join(args.site_dir, f"L{finest}"))):
        im.save(os.path.join(args.out, f"ground_{k}.png"))
    for k, im in enumerate(riverbed_views(os.path.join(args.site_dir, "L4"))):
        im.save(os.path.join(args.out, f"riverbed_{k}.png"))
    print("wrote", args.out)


if __name__ == "__main__":
    main()
