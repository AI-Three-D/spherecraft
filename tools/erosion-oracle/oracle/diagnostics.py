"""Checks a level's output against its parent. Reported, not tuned against: they catch broken hierarchy or water.

    hierarchy   area-weighted mean of the child minus the same mean of the parent upsampled over every parent
                cell (4x4 child cells), and over 2x2 and 4x4 parent cells, all-land blocks in the core; the
                coupling holds the larger two within a few metres and leaves single parent cells free
    rivers      parent rivers that have a child river within 1.5 parent cells, and the reverse
    water       internal sinks and dead ends (must be zero), lake and inland fractions
    residual    RMS of the child's own band (child minus parent upsampled)
    pattern     RMS of the mean residual by cell position inside a parent cell: a pattern locked to the parent
                grid (the block coupling made one of 2-5 m at L1; low-pass coupling about 1 m)
"""
from __future__ import annotations

import json
import os

import numpy as np
from scipy.spatial import cKDTree

from . import sphere, levels


def block_pattern(res, ok):
    """RMS (m) of the mean residual at each of the 16 cell positions inside a parent cell (4x4 block), over ok
    cells: a pattern locked to the parent grid. Grids (..., ny, nx) aligned to blocks."""
    P = np.array([[res[..., a::4, b::4][ok[..., a::4, b::4]].mean() for b in range(4)] for a in range(4)])
    return float(np.sqrt(np.mean((P - P.mean()) ** 2)))


def scale_errors(res, area, ok, prefix="hierarchy"):
    """res, area, ok: (..., ny, nx) child grids whose last two dims are multiples of 16. For blocks of 1, 2 and 4
    parent cells (4, 8, 16 child cells) that are ok everywhere: area-weighted block mean of res, |.| stats."""
    out = {}
    for name, b in (("block", 4), ("2cell", 8), ("4cell", 16)):
        sh = res.shape[:-2] + (res.shape[-2] // b, b, res.shape[-1] // b, b)
        ax = (len(sh) - 3, len(sh) - 1)
        a = area.reshape(sh)
        m = (res.reshape(sh) * a).sum(axis=ax) / a.sum(axis=ax)
        good = ok.reshape(sh).all(axis=ax)
        e = np.abs(m[good])
        if e.size:
            out[f"{prefix}_{name}_mean_abs_mean_m"] = float(e.mean())
            out[f"{prefix}_{name}_mean_abs_p95_m"] = float(np.percentile(e, 95))
            out[f"{prefix}_{name}_mean_abs_max_m"] = float(e.max())
    return out


def region_report(out_dir, q_river=0.5):
    meta = json.load(open(os.path.join(out_dir, "meta.json")))
    reg = levels.Region(**meta["region"])
    ld = lambda k: np.load(os.path.join(out_dir, k + ".npy"))
    h, tgt = ld("h").astype(np.float64), ld("target").astype(np.float64)
    status = ld("status")
    core_m = reg.core_mask().reshape(-1)
    land = core_m & (status == 0)
    g = sphere.tile_graph(reg.face, reg.N, reg.i0, reg.j0, reg.nx, reg.ny, levels.R_PLANET)
    parent = levels.open_parent(meta["parent"])
    res = h - tgt
    cs = (slice(reg.halo, reg.ny - reg.halo), slice(reg.halo, reg.nx - reg.halo))
    rep = {
        "level": meta["level"],
        "coupling": meta.get("coupling", "block"),
        **scale_errors((h - tgt).reshape(reg.ny, reg.nx)[cs], g.area.reshape(reg.ny, reg.nx)[cs],
                       (status == 0).reshape(reg.ny, reg.nx)[cs]),
        "residual_rms_m": float(np.sqrt(np.mean(res[land] ** 2))),
        "residual_p05_p95_m": [float(np.percentile(res[land], 5)), float(np.percentile(res[land], 95))],
        "residual_min_max_m": [float(res[land].min()), float(res[land].max())],
        "block_pattern_rms_m": block_pattern(res.reshape(reg.ny, reg.nx)[cs], land.reshape(reg.ny, reg.nx)[cs]),
        "water": meta["hydro"],
    }
    # rivers: parent vs child inside the core
    pq = parent.field("Q_m3s").astype(np.float64)
    pidx = parent.nodes_near(reg, margin_cells=0)
    fi, fj = reg.frac_index(parent.xyz[pidx] / levels.R_PLANET)
    inside = (fi >= reg.halo) & (fi < reg.nx - reg.halo) & (fj >= reg.halo) & (fj < reg.ny - reg.halo)
    pidx = pidx[inside]
    prv = pidx[pq[pidx] >= q_river]
    cq = ld("Q_m3s").astype(np.float64)
    crv = np.nonzero(core_m & (cq >= q_river))[0]
    dxp = levels.face_dx(parent.N)
    if prv.size and crv.size:
        tc = cKDTree(g.xyz[crv])
        dp, _ = tc.query(parent.xyz[prv])
        tp = cKDTree(parent.xyz[prv])
        dc, _ = tp.query(g.xyz[crv])
        rep["parent_rivers_matched"] = float(np.mean(dp <= 1.5 * dxp))
        rep["child_rivers_on_parent"] = float(np.mean(dc <= 1.5 * dxp))
    lk = ld("lake_depth").astype(np.float64)
    lab = ld("lake_label")
    inl = core_m & (lk > 0)
    rep["lake_depth_max_m"] = float(lk[inl].max()) if inl.any() else 0.0
    if inl.any():
        ids = np.unique(lab[inl])
        deepest = np.zeros(int(lab.max()) + 2)
        np.maximum.at(deepest, lab[inl] + 1, lk[inl])
        rep["lakes_in_core"] = int(ids.size)
        rep["lakes_deeper_than_20m"] = int((deepest > 20).sum())
    rep["parent_river_cells"] = int(prv.size)
    rep["child_river_cells"] = int(crv.size)
    with open(os.path.join(out_dir, "diagnostics.json"), "w") as f:
        json.dump(rep, f, indent=1)
    return rep


def planet_report(out_dir):
    """Whole-planet level: water, lake depths, residual against its target, and (L1) the difference from L0
    upsampled over 1, 2 and 4 parent cells and the in-block grid pattern."""
    meta = json.load(open(os.path.join(out_dir, "meta.json")))
    N = meta["N"]
    ld = lambda k: np.load(os.path.join(out_dir, k + ".npy")).astype(np.float64)
    h = ld("h")
    sea_file = os.path.join(out_dir, "ocean.npy")
    land = (np.load(sea_file) == 0) if os.path.exists(sea_file) else (ld("h_game") > levels.SEA)
    lk = ld("lake_depth")
    lab = np.load(os.path.join(out_dir, "lake_label.npy"))
    rep = {"level": meta.get("level", 0), "water": meta["hydro"], "lake_depth_max_m": float(lk.max())}
    if (lk > 0).any():
        deepest = np.zeros(int(lab.max()) + 2)
        np.maximum.at(deepest, lab[lk > 0] + 1, lk[lk > 0])
        rep["lakes_deeper_than_50m"] = int((deepest > 50).sum())
        rep["lake_depth_p50_p99_m"] = [float(np.percentile(lk[lk > 0], 50)), float(np.percentile(lk[lk > 0], 99))]
    if os.path.exists(os.path.join(out_dir, "target.npy")):
        res = (h - ld("target"))[land]
        rep["residual_rms_m"] = float(np.sqrt(np.mean(res ** 2)))
        rep["residual_min_max_m"] = [float(res.min()), float(res.max())]
    if meta.get("level", 0) >= 1:
        rep["coupling"] = meta.get("coupling", "block")
        rep["block_pattern_rms_m"] = block_pattern((h - ld("target")).reshape(6, N, N), land.reshape(6, N, N))
        rep.update(scale_errors((h - ld("target")).reshape(6, N, N),
                                sphere.planet_area(N, levels.R_PLANET).reshape(6, N, N), land.reshape(6, N, N)))
    with open(os.path.join(out_dir, "diagnostics.json"), "w") as f:
        json.dump(rep, f, indent=1)
    return rep
