"""Run the level chain for one validation site: L1, L2, L3 windows nested inside each other, centred on the site.

  python run_site.py --site alpine --l0 DATA/l0 --game DATA/inputs/planet-1024.f32 --out DATA/sites
  python run_site.py --site alpine ... --levels 1 2       (re-run some levels; later levels read earlier ones)
  python run_site.py --site alpine ... --l1 DATA/l1        (L2 from the whole-planet L1 instead of an L1 window)
"""
from __future__ import annotations

import argparse
import json
import math
import os

import numpy as np

from oracle import levels, render

SITES_JSON = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../valley_lab/sites.json")

# window sizes in cells of the level (core, halo): L1 49 km + 8 km, L2 24.6 km + 4 km, L3 12.3 km + 2 km
WINDOWS = {1: (192, 32), 2: (384, 64), 3: (768, 128)}


def site_direction(name):
    if name.startswith("dir:"):
        v = np.array([float(t) for t in name[4:].split(",")])
        return v / np.linalg.norm(v)
    s = json.load(open(SITES_JSON))
    lst = s if isinstance(s, list) else s.get("sites", list(s.values()))
    for x in lst:
        if x["id"] == name:
            a, b = math.radians(x["lat"]), math.radians(x["lon"])
            return np.array([math.cos(a) * math.cos(b), math.sin(a), math.cos(a) * math.sin(b)])
    raise KeyError(name)


def region_for(level, d):
    core, halo = WINDOWS[level]
    return levels.Region.around(d, 256 * 4 ** level, core, halo)


def review_image(out_dir, level, title):
    meta = json.load(open(os.path.join(out_dir, "meta.json")))
    reg = levels.Region(**meta["region"])
    ld = lambda k: np.load(os.path.join(out_dir, k + ".npy")).reshape(reg.ny, reg.nx)
    cm = reg.core_mask()
    sl = (slice(reg.halo, reg.ny - reg.halo), slice(reg.halo, reg.nx - reg.halo))
    dx = levels.face_dx(reg.N)
    h, tgt, hg = ld("h"), ld("target"), ld("h_game")
    oc = ld("ocean").astype(bool)
    qmin = {1: 0.5, 2: 0.2, 3: 0.1}[level]
    imgs = [
        render.label(render.render(hg[sl], dx, ocean=oc[sl]), "game terrain"),
        render.label(render.render(tgt[sl], dx, ocean=oc[sl]), f"parent (L{level - 1}) upsampled"),
        render.label(render.render(h[sl], dx, ocean=oc[sl], alluvium=ld("alluvium")[sl]), f"L{level} terrain"),
        render.label(render.render(h[sl], dx, ocean=oc[sl], lake_depth=ld("lake_depth")[sl],
                                   river_q=ld("Q_m3s")[sl], river_q_min=qmin, river_q_max=200,
                                   alluvium=ld("alluvium")[sl]), f"L{level} + rivers/lakes"),
    ]
    scale = max(1, 512 // imgs[0].width)
    if scale > 1:
        imgs = [im.resize((im.width * scale, im.height * scale)) for im in imgs]
    g = render.grid(imgs, 2)
    g.save(os.path.join(out_dir, "review.png"))
    del cm
    return g


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--site", required=True)
    ap.add_argument("--l0", required=True)
    ap.add_argument("--l1", default=None, help="whole-planet L1 run (otherwise an L1 window is solved)")
    ap.add_argument("--game", required=True)
    ap.add_argument("--game-n", type=int, default=1024)
    ap.add_argument("--out", required=True)
    ap.add_argument("--levels", type=int, nargs="*", default=[1, 2, 3])
    ap.add_argument("--steps", type=int, default=None)
    args = ap.parse_args()
    d = site_direction(args.site)
    game = levels.GameInput(args.game, args.game_n)
    base = os.path.join(args.out, args.site)
    for L in args.levels:
        spec = levels.level_spec(L)
        out = os.path.join(base, f"L{L}")
        if L == 1:
            parent = args.l0
        elif L == 2 and args.l1:
            parent = args.l1
        else:
            parent = os.path.join(base, f"L{L - 1}")
        reg = region_for(L, d)
        levels.run_region(parent, reg, spec, game, out, steps=args.steps)
        review_image(out, L, args.site)
        print("wrote", out, flush=True)


if __name__ == "__main__":
    main()
