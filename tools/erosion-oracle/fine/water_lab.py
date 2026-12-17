"""Standing water and flow on a baked fine window (bakeGround.mjs): fill-spill-merge on the ground itself.

  python water_lab.py WINDOW_DIR LEVEL_DIR [--leak M_PER_YR]

The climate is the oracle level's at each node (flowWater.mjs climateWater: runoff and the lake loss; CLIMATE=file.json
overrides its settings, CLIMATE_DEFAULTS); water from
outside enters where the level's rivers cross into the window. Writes WINDOW_DIR/water.npz (level, depth, q,
receiver, labels) and WINDOW_DIR/water.png (map), and prints the numbers.
"""
from __future__ import annotations

import argparse
import json
import math
import os

import numpy as np
from scipy import ndimage

import fsm

# Today's water climate: configuration (the studio's), CLIMATE=file.json overriding these keys. The defaults are the
# oracle's (climate.py, flowWater.mjs): precipitation from the game's humidity, potential evaporation from the
# temperature, a lapse rate with height and orographic precipitation (m/yr per metre above sea level, up to a cap).
CLIMATE_DEFAULTS = {"lapseCPerM": 0.0065, "orographicPerM": 0.35e-3, "orographicMaxM": 1.0, "precipMinMm": 50.0,
                    "precipMaxMm": 2600.0, "petPerDegMm": 55.0, "petZeroC": -5.0}
CLIMATE = dict(CLIMATE_DEFAULTS)
if os.environ.get("CLIMATE"):
    with open(os.environ["CLIMATE"]) as f:
        extra = json.load(f)
    unknown = set(extra) - set(CLIMATE_DEFAULTS)
    if unknown:
        raise SystemExit(f"CLIMATE: unknown keys {sorted(unknown)}")
    CLIMATE.update(extra)
LAPSE, ORO, ORO_MAX = CLIMATE["lapseCPerM"], CLIMATE["orographicPerM"], CLIMATE["orographicMaxM"]
P_MIN, P_SPAN = CLIMATE["precipMinMm"], CLIMATE["precipMaxMm"] - CLIMATE["precipMinMm"]
PET_K, PET_0 = CLIMATE["petPerDegMm"], CLIMATE["petZeroC"]


def climate(temp, hum, h, h_ref):
    t = temp - LAPSE * (h - h_ref)
    add = min(ORO_MAX, ORO * max(h, 0))
    x = min(1, max(0, (hum - 0.1) / 0.8))
    P = P_MIN + P_SPAN * x * x + 1000 * add
    PET = max(0, PET_K * (t - PET_0))
    phi = PET / P
    aet = P * (1 + phi - (1 + phi ** 2.6) ** (1 / 2.6))
    return max(0, P - aet) / 1000, max(0, PET - aet) / 1000, P, PET


def cube_dir(face, x, y):
    v = [[1, y, -x], [-1, y, x], [x, 1, -y], [x, -1, y], [x, y, 1], [-x, y, -1]][face]
    v = np.array(v, float)
    return v / np.linalg.norm(v)


def node_cells(face, N, i0, j0, n, NL):
    """The level cell (face * NL^2 + j * NL + i, waterGraph.js dirToCell) of each node of a window (n x n nodes at
    face-grid offset i0, j0 of a face grid N), by the node's direction: also where the window reaches past its face."""
    x = 2 * (i0 + np.arange(n)) / N - 1
    y = 2 * (j0 + np.arange(n)) / N - 1
    X, Y = np.meshgrid(x, y)
    one = np.ones_like(X)
    d = [np.stack(v) for v in ([one, Y, -X], [-one, Y, X], [X, one, -Y], [X, -one, Y], [X, Y, one], [-X, Y, -one])][face]
    dx, dy, dz = d
    ax, ay, az = np.abs(dx), np.abs(dy), np.abs(dz)
    f = np.where((ax >= ay) & (ax >= az), np.where(dx > 0, 0, 1), np.where(ay >= az, np.where(dy > 0, 2, 3), np.where(dz > 0, 4, 5)))
    with np.errstate(divide="ignore", invalid="ignore"):
        u = np.select([f == 0, f == 1, f == 2, f == 3, f == 4, f == 5], [-dz / dx, dz / -dx, dx / dy, dx / -dy, dx / dz, -dx / -dz])
        v = np.select([f == 0, f == 1, f == 2, f == 3, f == 4, f == 5], [dy / dx, dy / -dx, -dz / dy, dz / -dy, dy / dz, dy / -dz])
    i = np.clip(np.floor((u + 1) / 2 * NL + 1e-7), 0, NL - 1).astype(np.int64)
    j = np.clip(np.floor((v + 1) / 2 * NL + 1e-7), 0, NL - 1).astype(np.int64)
    return f.astype(np.int64) * NL * NL + j * NL + i


def forcing(window, level, ground="ground.f32", quiet=False):
    """The window's ground, climate and water from outside: a dict."""
    W = json.load(open(os.path.join(window, "window.json")))
    n = W["nx"] + 1
    z = np.fromfile(os.path.join(window, "ground.f32"), np.float32).reshape(n, n)
    cell = W["cellM"]
    area = cell * cell
    meta = json.load(open(os.path.join(level, "meta.json")))
    NL = meta["N"]
    s = W["N"] // NL
    ld = lambda k: np.load(os.path.join(level, k + ".npy"), mmap_mode="r")
    face, i0, j0 = W["face"], W["i0"], W["j0"]
    # each node's level cell, by its direction: a window may reach over the edge of its face, and its nodes there lie
    # in another face's cells (the node's own face index and row would be the edge row of its face, clipped)
    cid = node_cells(face, W["N"], i0, j0, n, NL)
    c0 = int(cid[n // 2, n // 2])
    r, loss0, P, PET = climate(float(ld("temp")[c0]), float(ld("hum")[c0]), float(np.median(z)), float(ld("h_game")[c0]))
    (print if not quiet else (lambda *x: None))(f"climate at the centre: P {P:.0f} mm, PET {PET:.0f} mm, runoff {r * 1000:.0f} mm/yr, lake loss {loss0 * 1000:.0f} mm/yr")
    # runoff per cell: the climate of the node's own level cell (its temperature and humidity: a window spans 100-200 km
    # of differing climate; the centre cell's alone gave its wet and dry sides the same rain) at the node's own height
    # (colder and wetter higher up, as flowWater.mjs)
    tt = np.asarray(ld("temp"))[cid] - LAPSE * (z - np.asarray(ld("h_game"))[cid])
    add = np.minimum(ORO_MAX, ORO * np.maximum(z, 0))
    xh = np.clip((np.asarray(ld("hum"))[cid] - 0.1) / 0.8, 0, 1)
    Pc = P_MIN + P_SPAN * xh * xh + 1000 * add
    PETc = np.maximum(0, PET_K * (tt - PET_0))
    phi = PETc / Pc
    aet = Pc * (1 + phi - (1 + phi ** 2.6) ** (1 / 2.6))
    runoff = (np.maximum(0, Pc - aet) / 1000 * area).astype(np.float32)
    # a water surface's loss over what the land there loses, by the node's own climate (m/yr)
    loss = (np.maximum(0, PETc - aet) / 1000).astype(np.float32)
    src = np.zeros(z.shape, np.float32)   # m^3/s entering from outside
    # inflow: level cells outside the window whose receiver lies inside it (any face), at the lowest node of the
    # receiver's cell
    Q, rcv = ld("Q_m3s"), ld("receiver")
    inner = np.zeros(z.shape, bool)
    inner[2:-2, 2:-2] = True
    inside = np.unique(cid)
    allc = np.arange(len(rcv))
    feeds = np.isin(np.asarray(rcv), inside) & ~np.isin(allc, inside) & (np.asarray(Q) > 0)
    inflow = 0.0
    entries = []
    order = np.argsort(cid, axis=None)
    sorted_c = cid.ravel()[order]
    for c in np.nonzero(feeds)[0]:
        t = int(rcv[c])
        q = float(Q[c]) * 3.15576e7
        lo, hi = np.searchsorted(sorted_c, t), np.searchsorted(sorted_c, t, side="right")
        nodes = order[lo:hi]
        if len(nodes) == 0:
            continue
        # its lowest node inside the window's edge; a cell only the edge nodes touch gives its node two in
        own = nodes[inner.ravel()[nodes]]
        k = (own if len(own) else nodes)[np.argmin(z.ravel()[own if len(own) else nodes])]
        fy, fx = divmod(int(k), n)
        fy, fx = min(n - 3, max(2, fy)), min(n - 3, max(2, fx))
        runoff[fy, fx] += q
        src[fy, fx] += q / 3.15576e7
        inflow += q
        if q / 3.15576e7 >= 0.25:
            entries.append((fx, fy))
    (print if not quiet else (lambda *x: None))(f"inflow from outside: {inflow / 3.15576e7:.2f} m3/s; own runoff {(runoff.sum() - inflow) / 3.15576e7:.2f} m3/s")
    outlet = np.zeros(z.shape, np.uint8)
    outlet[0, :] = outlet[-1, :] = outlet[:, 0] = outlet[:, -1] = 1
    # where a river enters, the water runs into the window: the edge beside its entry block (and one block either
    # side) is closed, or the flood would send it straight back out over the edge at the same height
    for fx, fy in entries:
        x0, x1 = max(0, fx - 2 * s), min(n, fx + 2 * s + 1)
        y0, y1 = max(0, fy - 2 * s), min(n, fy + 2 * s + 1)
        if fy <= s + 2: outlet[0, x0:x1] = 0
        if fy >= n - 1 - s - 2: outlet[-1, x0:x1] = 0
        if fx <= s + 2: outlet[y0:y1, 0] = 0
        if fx >= n - 1 - s - 2: outlet[y0:y1, -1] = 0
    # the sea: ground under sea level where the level has its ocean (ocean.npy, its cell nearest each node); a hollow
    # inland whose floor lies under sea level is not the sea, but a basin like any other (it fills to its sill)
    if os.path.exists(os.path.join(level, "ocean.npy")):
        ocean = np.asarray(ld("ocean")).ravel()[cid] > 0
        # and all ground under sea level joined to it: the game draws the sea wherever its ground lies under sea level,
        # so flats and lagoons at the coast that the level (128 m cells) calls land are sea where the game draws them
        below = z < meta["sea_level"]
        lab, _ = ndimage.label(below, structure=np.ones((3, 3), bool))
        keep = np.unique(lab[ocean & below])
        sea = np.isin(lab, keep[keep > 0])
    else:
        sea = z < meta["sea_level"]
    outlet[sea] = 1
    return dict(W=W, n=n, z=z, cell=cell, area=area, meta=meta, runoff=runoff, loss=loss, loss0=loss0, r=r, P=P, PET=PET, inflow=inflow, outlet=outlet, src=src, sea=sea)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("window")
    ap.add_argument("level")
    ap.add_argument("--leak", type=float, default=0.0, help="m/yr a water surface loses to the ground (seepage)")
    ap.add_argument("--min-depth", type=float, default=0.05)
    a = ap.parse_args()
    F = forcing(a.window, a.level)
    W, n, z, cell, area, meta, runoff, loss, r, P, PET, inflow, outlet = (F[k] for k in ("W", "n", "z", "cell", "area", "meta", "runoff", "loss", "r", "P", "PET", "inflow", "outlet"))
    lv, node, leaf, st = fsm.solve(z, outlet, runoff, loss + a.leak, area)
    depth = np.where(np.isfinite(lv), lv - z, 0).astype(np.float32)
    wet = depth > a.min_depth
    surface = np.where(np.isfinite(lv), np.maximum(lv, z), z).astype(np.float32)
    rc, q = fsm.flow(surface, outlet, runoff, wet.astype(np.uint8), loss + a.leak, area)
    lab, nb = ndimage.label(wet, structure=np.ones((3, 3)))
    sizes = np.bincount(lab.ravel())[1:] * area
    print(f"depression tree: {st[0]} nodes, {st[1]} pits, {st[2]} hold water; water bodies {nb}, wet {wet.mean() * 100:.2f} % of the window")
    edges = [0, 100, 1e3, 1e4, 1e5, 1e6, 1e8]
    hist = np.histogram(sizes, edges)[0]
    print("bodies by area (m2):", ", ".join(f"{edges[i]:g}-{edges[i + 1]:g}: {hist[i]}" for i in range(len(hist))))
    big = np.argsort(sizes)[::-1][:8]
    rows = []
    for b in big:
        m = lab == b + 1
        A = sizes[b]
        per = (m ^ ndimage.binary_erosion(m)).sum() * cell
        rows.append((A / 1e6, depth[m].max(), depth[m].mean(), per / (2 * math.sqrt(math.pi * A))))
    print("largest (km2, max depth, mean depth, shore development):", "; ".join(f"{x[0]:.3f} {x[1]:.1f} {x[2]:.1f} {x[3]:.2f}" for x in rows))
    qs = q / 3.15576e7
    print(f"cells with Q > 0.25 m3/s: {(qs > 0.25).mean() * 100:.2f} %, max Q {qs.max():.1f} m3/s")
    np.savez_compressed(os.path.join(a.window, "water.npz"), level=lv, depth=depth, q=qs.astype(np.float32), rcv=rc, label=lab.astype(np.int32))
    lv.astype(np.float32).tofile(os.path.join(a.window, "level.f32"))
    lab.astype(np.int32).tofile(os.path.join(a.window, "label.i32"))
    qs.astype(np.float32).tofile(os.path.join(a.window, "q.f32"))
    rc.astype(np.int32).tofile(os.path.join(a.window, "rcv.i32"))
    (loss + a.leak).astype(np.float32).tofile(os.path.join(a.window, "loss.f32"))   # m/yr per cell, as the solve had it
    F["sea"].astype(np.uint8).tofile(os.path.join(a.window, "sea.u8"))
    json.dump({"climate": {"runoffM": r, "lossM": F["loss0"], "lossMeanM": float(loss.mean()), "P": P, "PET": PET, "config": CLIMATE}, "inflowM3s": inflow / 3.15576e7, "bodies": int(nb),
               "wetShare": float(wet.mean()), "leak": a.leak}, open(os.path.join(a.window, "water.json"), "w"), indent=1)
    render(z, depth, qs, cell, os.path.join(a.window, "water.png"))


def render(z, depth, q, cell, out, step=1):
    from PIL import Image
    gy, gx = np.gradient(z.astype(np.float64), cell)
    lx, ly, lz = -0.6, -0.6, 0.53
    shade = (-gx * lx - gy * ly + lz) / np.sqrt(gx * gx + gy * gy + 1)
    shade = np.clip(shade / 0.9, 0, 1)
    lo, hi = np.percentile(z, [1, 99])
    t = np.clip((z - lo) / max(1, hi - lo), 0, 1)[..., None]
    base = (1 - t) * np.array([0.55, 0.62, 0.42]) + t * np.array([0.75, 0.70, 0.60])
    rgb = base * (0.35 + 0.75 * shade[..., None])
    d = np.clip(depth / 4, 0, 1)[..., None]
    water = (depth > 0.05)[..., None]
    rgb = np.where(water, (1 - d) * np.array([0.35, 0.55, 0.75]) + d * np.array([0.08, 0.2, 0.42]), rgb)
    riv = (q > 0.25) & (depth <= 0.05)
    rgb[riv] = [0.15, 0.35, 0.85]
    img = (np.clip(rgb, 0, 1) * 255).astype(np.uint8)[::-1]
    Image.fromarray(img).save(out)


if __name__ == "__main__":
    main()
