"""Today's hydrology on an evolved surface: discharge, lakes with a water balance, rivers and drainage basins.

Erosion runs under a wetter past climate (climate.erosion_runoff); the water shown in the game follows today's
climate. Lakes fill their depressions when inflow beats evaporation from the full lake (overflowing lakes chain
downstream); otherwise the level drops until evaporation equals inflow (terminal lakes), or the lake dries to a pan.
"""
from __future__ import annotations

import json
import os

import numpy as np

from . import core

YEAR_S = 365.25 * 86400.0


def hydrology(g: core.Graph, h, status, runoff, lake_net, sea_level=-50.0, inflow=None, river_q_min=0.25,
              width_coef=3.5, width_exp=0.5, depth_coef=0.30, depth_exp=0.35):
    n = g.n
    fixed = status.astype(np.uint8)
    pexp = np.full(n, 50.0, np.float32)  # single-flow tree for the river network
    r = core.route(g, h, fixed, pexp)
    label, roots = core.lakes(g, r)
    src = runoff * g.area
    if inflow is not None:
        src = src + inflow
    # inflow to each lake = accumulation without losses evaluated at its root; then apply the balance
    nl = roots.size
    m = label >= 0
    lake_area = np.bincount(label[m], weights=g.area[m], minlength=nl) if nl else np.zeros(0)
    lake_evap = np.bincount(label[m], weights=(g.area * lake_net)[m], minlength=nl) if nl else np.zeros(0)
    loss = np.zeros(n)
    if nl:
        loss[roots] = np.maximum(lake_evap, 0.0)
    Q = core.accumulate(g, r, src, loss)            # m^3/yr after lake losses
    Qraw = core.accumulate(g, r, src, None)         # without losses (diagnostic)
    # inflow at roots before the loss is Q[root] (accumulate subtracts loss when passing on, not in out[])
    level = np.full(nl, np.nan)
    kind = np.zeros(nl, np.uint8)                   # 1 overflowing, 2 terminal, 3 dry pan
    lake_depth = np.zeros(n)
    if nl:
        q_in = Q[roots]
        spill = r.hf[roots]
        order = np.lexsort((h[m], label[m]))
        idx = np.nonzero(m)[0][order]
        lab = label[idx]
        starts = np.searchsorted(lab, np.arange(nl))
        ends = np.searchsorted(lab, np.arange(nl), side="right")
        for L in range(nl):
            cells = idx[starts[L]:ends[L]]
            e = lake_net[cells]
            ev_full = np.sum(np.maximum(e, 0) * g.area[cells])
            if q_in[L] >= ev_full or ev_full <= 0:
                level[L] = spill[L]
                kind[L] = 1
                continue
            # terminal: rising level adds cells in height order; evaporation of the wetted set
            cum = np.cumsum(np.maximum(e, 0) * g.area[cells])
            k = int(np.searchsorted(cum, q_in[L], side="right"))
            if k == 0:
                level[L] = h[cells[0]]
                kind[L] = 3
                continue
            k = min(k, cells.size - 1)
            # level between the k-th cell's height and the next one, interpolated
            lo = h[cells[k - 1]]
            hi = h[cells[k]] if k < cells.size else spill[L]
            frac = (q_in[L] - cum[k - 1]) / max(cum[k] - cum[k - 1], 1e-9) if k < cells.size else 1.0
            level[L] = lo + np.clip(frac, 0, 1) * (hi - lo)
            kind[L] = 2
        lv = level[label[m]]
        lake_depth[m] = np.maximum(lv - h[m], 0.0)
    # sea-draining vs inland
    to_sea = np.zeros(n, np.uint8)
    terminal_node = np.zeros(n, bool)
    if nl:
        terminal_node[m] = kind[label[m]] >= 2
    init = np.full(n, -1, np.int32)
    init[fixed == 1] = 1
    init[terminal_node] = 0
    to_sea = (core.propagate(r, init, none=0) == 1).astype(np.uint8)
    st = r.stack
    rc = r.srcv
    Q_m3s = Q / YEAR_S
    river = (Q_m3s >= river_q_min) & (fixed == 0) & (lake_depth <= 0.0)
    width = np.where(river, width_coef * Q_m3s ** width_exp, 0.0)
    depth = np.where(river, depth_coef * Q_m3s ** depth_exp, 0.0)
    land = fixed == 0
    dead = land & (to_sea == 0) & ~terminal_node
    # dead ends: land whose water reaches neither the sea nor a terminal lake (must be zero)
    dead_end = _dead_ends(st, rc, fixed, terminal_node, label, kind)
    summary = {
        "lakes": int(nl), "overflowing": int((kind == 1).sum()), "terminal": int((kind == 2).sum()),
        "dry_pans": int((kind == 3).sum()),
        "lake_area_km2": float(g.area[lake_depth > 0].sum() / 1e6),
        "inland_land_frac": float(1.0 - to_sea[land & ~terminal_node].mean()) if land.any() else 0.0,
        "river_cells": int(river.sum()),
        "river_length_km": float(np.sum(np.sqrt(g.area[river])) / 1e3),
        "max_Q_m3s": float(Q_m3s[land].max()) if land.any() else 0.0,
        "internal_sinks": int(r.sinks),
        "dead_end_cells": int(dead_end),
    }
    del dead, Qraw
    return {
        "Q_m3s": Q_m3s, "lake_depth": lake_depth, "lake_label": label, "lake_level": level, "lake_kind": kind,
        "lake_roots": roots, "receiver": r.srcv, "filled": r.hf, "to_sea": to_sea, "river": river,
        "width": width, "depth": depth, "summary": summary, "stack": r.stack,
    }


def _propagate_sea(stack, rcv, fixed, terminal_node, out):
    # receivers precede donors in the stack
    for i in stack:
        if fixed[i]:
            out[i] = 1
        elif terminal_node[i]:
            out[i] = 0
        else:
            j = rcv[i]
            out[i] = out[j] if j >= 0 else 0


def _dead_ends(stack, rcv, fixed, terminal_node, label, kind):
    # a free node with no receiver that is not in a terminal lake is a dead end
    free = fixed == 0
    no_rcv = rcv < 0
    return int(np.sum(free & no_rcv & ~terminal_node))


def save(hy, out):
    np.save(os.path.join(out, "Q_m3s.npy"), hy["Q_m3s"].astype(np.float32))
    np.save(os.path.join(out, "lake_depth.npy"), hy["lake_depth"].astype(np.float32))
    np.save(os.path.join(out, "lake_label.npy"), hy["lake_label"])
    np.save(os.path.join(out, "receiver.npy"), hy["receiver"])
    np.save(os.path.join(out, "river_width.npy"), hy["width"].astype(np.float32))
    np.save(os.path.join(out, "to_sea.npy"), hy["to_sea"])
    lakes = [{"level": float(l), "kind": int(k), "root": int(r)}
             for l, k, r in zip(hy["lake_level"], hy["lake_kind"], hy["lake_roots"])]
    with open(os.path.join(out, "lakes.json"), "w") as f:
        json.dump(lakes, f)
