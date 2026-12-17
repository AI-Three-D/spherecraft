"""The lab's fixed validation set: L1 windows chosen by rule, never by eye.

  python -m oracle.labsites GAME_INPUT.f32 OUT.json [--per-class 2]

A site's class comes from fields that do not depend on any run: the game's climate (temperature and humidity at
its ground) and the world-anchored provinces (oracle/tectonics.py). So the set stays the same whatever the
simulator does, and a change is judged on the same ground every time. Candidates are the points of a Fibonacci
lattice, visited in a fixed scrambled order (golden-ratio sequence, so the picks spread over the planet instead of
starting at a pole); the classes pick in turn, rarest first (CLASS_ORDER), each taking the first candidates whose
window means pass its test and that lie at least MIN_SEPARATION_M from every site already taken. Window means are over a 7 x 7 grid across the window's core.

Thresholds are set from the window means over a 1024-point lattice of land windows (2026-12-14): a window's mean
belt reaches 0.31 at the 95th percentile, its mean plateau 0.09 (a plateau is patchy: half the windows touch one),
and only about 2 % of land windows are drier than humidity 0.3 (precipitation ~0.2 m/yr against a potential
evaporation of ~1.4 m/yr at 20 C: arid).

Classes (what each one is for):

  glacial_lowland   low ground in the band an ice sheet covers in a glacial and leaves in an interglacial: lake
                    country (Finland, the Canadian Shield)
  alpine            young mountain belts whose summits hold glaciers in a glacial and valleys that are ice-free
                    today: cirques, troughs, trough lakes, torrents (reference 2)
  temperate_hills   humid hill country never glaciated: ordinary river land, forest streams (reference 1)
  dry_basins        arid land: closed basins, salt pans, ephemeral rivers
  tundra_lowland    cold lowland: meandering rivers on wide floodplains, ponds (reference 3)
  plateau_canyons   uplifted plateaus: incised canyons with rivers on their floors (reference 4)

Plus the owner's two example spots (black32, purple31).
"""
from __future__ import annotations

import argparse
import json
import math

import numpy as np

from . import levels, sphere, tectonics

MIN_SEPARATION_M = 66000.0  # a whole L1 window (49 km core + 2 x 8 km halo): windows do not overlap. (80 km left no
                            # room for the rare classes: on a planet of radius 131 km each site then excludes a tenth
                            # of the surface)
WINDOW_CORE_M = 49000.0      # an L1 window's core (192 cells of 256 m)
OWNER_SITES = {"black32": (-0.42285, 0.29944, 0.85530), "purple31": (-0.36372, 0.49204, 0.79095)}

CLASSES = {
    "glacial_lowland": lambda m: (-5 <= m["temp"] <= 2) and m["belt"] < 0.15 and m["ranges"] < 0.15
    and m["plateau"] < 0.05 and m["dome"] < 0.2 and m["land"] >= 0.8,
    "alpine": lambda m: m["belt"] >= 0.25 and m["age"] <= 0.65 and (-8 <= m["temp"] <= 16) and m["land"] >= 0.7,
    "temperate_hills": lambda m: (8 <= m["temp"] <= 20) and m["hum"] >= 0.45 and m["belt"] < 0.15
    and m["plateau"] < 0.06 and m["land"] >= 0.8,
    "dry_basins": lambda m: m["hum"] <= 0.30 and m["temp"] >= 5 and m["land"] >= 0.8,
    "tundra_lowland": lambda m: (-13 <= m["temp"] <= -6) and m["belt"] < 0.15 and m["ranges"] < 0.15
    and m["land"] >= 0.7,
    "plateau_canyons": lambda m: m["plateau"] >= 0.08 and m["temp"] >= 3 and m["land"] >= 0.8,
}

CLASS_ORDER = ("dry_basins", "plateau_canyons", "alpine", "glacial_lowland", "tundra_lowland", "temperate_hills")


def fibonacci(n):
    k = np.arange(n) + 0.5
    y = 1.0 - 2.0 * k / n
    r = np.sqrt(1.0 - y * y)
    a = np.pi * (3.0 - np.sqrt(5.0)) * k
    return np.stack([r * np.cos(a), y, r * np.sin(a)], axis=1)


def _tangent_grid(d, half_m, k=7):
    """k x k directions on the tangent plane at d, spanning +-half_m (m) on the ground."""
    ref = np.array([0.0, 1.0, 0.0]) if abs(d[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
    a = np.cross(d, ref)
    a /= np.linalg.norm(a)
    b = np.cross(d, a)
    s = np.linspace(-1, 1, k) * half_m / levels.R_PLANET
    u, v = np.meshgrid(s, s)
    p = d[None, :] + u.reshape(-1, 1) * a[None, :] + v.reshape(-1, 1) * b[None, :]
    return p / np.linalg.norm(p, axis=1, keepdims=True)


def window_means(d, game):
    pts = _tangent_grid(d, 0.5 * WINDOW_CORE_M)
    xyz = pts * levels.R_PLANET
    prov = tectonics.provinces(xyz, levels.face_dx(256))
    h = game.h(pts)
    land = h > levels.SEA
    out = {"temp": float(np.mean(game.t(pts)[land])) if land.any() else -99.0,
           "hum": float(np.mean(game.u(pts)[land])) if land.any() else 0.0,
           "land": float(land.mean()), "h_game": float(np.mean(h[land])) if land.any() else levels.SEA,
           "plateau_max": float(prov.plateau.max())}
    for k in ("belt", "age", "plateau", "basin", "ranges", "dome", "hills", "swell", "hard"):
        out[k] = float(np.mean(getattr(prov, k)))
    lat = math.degrees(math.asin(float(d[1])))
    out["lat"] = round(lat, 2)
    return out


def select(game_path, game_n=512, per_class=2, lattice=4096):
    game = levels.GameInput(game_path, game_n)
    pts = fibonacci(lattice)
    order = np.argsort((np.arange(lattice) * 0.6180339887498949) % 1.0, kind="stable")
    sites = []
    taken = []

    def far(d):
        return all(levels.R_PLANET * math.acos(float(np.clip(np.dot(d, t), -1, 1))) >= MIN_SEPARATION_M
                   for t in taken)

    for name, d in OWNER_SITES.items():
        d = np.array(d) / np.linalg.norm(d)
        sites.append({"name": name, "class": "owner", "dir": [round(float(x), 5) for x in d],
                      "means": window_means(d, game)})
        taken.append(d)
    count = {c: 0 for c in CLASSES}
    cache = {}
    for c in CLASS_ORDER:            # rarest first, so common classes cannot take the only places a rare one has
        test = CLASSES[c]
        for k in order:
            if count[c] >= per_class:
                break
            d = pts[k]
            if not far(d):
                continue
            if k not in cache:
                cache[k] = window_means(d, game)
            m = cache[k]
            if test(m):
                count[c] += 1
                sites.append({"name": f"{c}{count[c]}", "class": c, "dir": [round(float(x), 5) for x in d],
                              "lattice_index": int(k), "means": m})
                taken.append(d)
    return {"rule": __doc__.split("Classes")[0].strip(), "radius": levels.R_PLANET, "game": game_path,
            "per_class": per_class, "lattice": lattice, "missing": {c: per_class - v for c, v in count.items()
                                                                    if v < per_class},
            "sites": sites}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("game")
    ap.add_argument("out")
    ap.add_argument("--game-n", type=int, default=512)
    ap.add_argument("--per-class", type=int, default=2)
    a = ap.parse_args()
    res = select(a.game, a.game_n, a.per_class)
    with open(a.out, "w") as f:
        json.dump(res, f, indent=1)
    for s in res["sites"]:
        m = s["means"]
        print(f"{s['name']:18s} lat {m['lat']:6.1f}  T {m['temp']:6.1f}  hum {m['hum']:.2f}  land {m['land']:.2f}  "
              f"belt {m['belt']:.2f} plateau {m['plateau']:.2f} basin {m['basin']:.2f}")
    if res["missing"]:
        print("missing", res["missing"])


if __name__ == "__main__":
    main()
