"""River network as vectors: reaches between sources, junctions, lakes and the sea.

Built from today's single-flow receiver tree (hydro.hydrology). Each reach is a node path with discharge, bed
height, water-surface height (non-increasing downstream), width, depth and Strahler order. Reaches end at a
junction (shared node), a lake shore or the sea, so the set is a connected network.
"""
from __future__ import annotations

import json
import os

import numpy as np

from . import core


def extract(g: core.Graph, h, hy, q_min=0.25, status=None, width_coef=3.5, width_exp=0.5, depth_coef=0.30,
            depth_exp=0.35, freeboard=0.25):
    """Reaches of all nodes with Q >= q_min. Hydraulic geometry (bankfull) from discharge, for every river node.
    The erosion grid's node height is the valley-floor (floodplain) level, so the water surface sits a
    freeboard below it and the bed one depth below the surface."""
    Q = hy["Q_m3s"]
    rcv = hy["receiver"]
    lake = hy["lake_depth"] > 0
    land = np.ones(g.n, bool) if status is None else status == 0
    river = (Q >= q_min) & land & ~lake
    n = g.n
    # river donors per node
    has = river & (rcv >= 0)
    donors = np.bincount(rcv[has], minlength=n)
    head = river & ((donors == 0) | (donors >= 2))
    # Strahler order along the stack (donors first), river nodes only
    order = np.zeros(n, np.int32)
    maxo = np.zeros(n, np.int32)
    cnt = np.zeros(n, np.int32)
    stack = hy["stack"]
    rstack = stack[river[stack]]
    for i in rstack[::-1]:
        o = 1 if maxo[i] == 0 else (maxo[i] + 1 if cnt[i] >= 2 else maxo[i])
        order[i] = o
        j = rcv[i]
        if j >= 0 and river[j]:
            if o > maxo[j]:
                maxo[j], cnt[j] = o, 1
            elif o == maxo[j]:
                cnt[j] += 1
    reaches = []
    for s in np.nonzero(head)[0]:
        path = [int(s)]
        j = rcv[s]
        while j >= 0 and river[j] and not head[j]:
            path.append(int(j))
            j = rcv[j]
        if j >= 0:
            path.append(int(j))  # junction, lake shore or sea node closes the reach
        reaches.append(path)
    off = np.zeros(len(reaches) + 1, np.int64)
    off[1:] = np.cumsum([len(p) for p in reaches])
    nodes = np.concatenate([np.array(p, np.int64) for p in reaches]) if reaches else np.zeros(0, np.int64)
    width = width_coef * np.maximum(Q, 0.0) ** width_exp
    depth = depth_coef * np.maximum(Q, 0.0) ** depth_exp
    # water surface: a freeboard below the floor, made non-increasing downstream along reaches and across junctions
    ws = np.where(lake, h + hy["lake_depth"], h - freeboard * depth)
    ws_mono = ws.copy()
    # a node's surface may not stand above any upstream river surface (upstream first)
    for i in rstack[::-1]:
        j = rcv[i]
        if j >= 0 and river[j] and ws_mono[j] > ws_mono[i]:
            ws_mono[j] = ws_mono[i]
    return {
        "offsets": off, "nodes": nodes, "Q_m3s": Q[nodes].astype(np.float32), "bed": h[nodes].astype(np.float32),
        "surface": ws_mono[nodes].astype(np.float32), "width": width[nodes].astype(np.float32),
        "depth": depth[nodes].astype(np.float32), "order": order[nodes].astype(np.int8),
        "xyz": g.xyz[nodes].astype(np.float32), "count": len(reaches),
        "length_km": float(sum(np.linalg.norm(np.diff(g.xyz[p], axis=0), axis=1).sum() for p in reaches) / 1e3),
        "max_order": int(order.max()) if river.any() else 0,
    }


def save(net, out_dir, name="rivers"):
    np.savez_compressed(os.path.join(out_dir, name + ".npz"),
                        **{k: v for k, v in net.items() if isinstance(v, np.ndarray)})
    with open(os.path.join(out_dir, name + ".json"), "w") as f:
        json.dump({"reaches": net["count"], "length_km": net["length_km"], "max_order": net["max_order"]}, f)
