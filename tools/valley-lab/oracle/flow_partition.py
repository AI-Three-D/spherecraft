"""Partition an explicitly supplied drainage graph without losing upstream flow.

This is a discrete shared-grid handoff, not a planet solver or a river-layout
algorithm. Receiver edges, cell sources, and water ownership belong to the
caller. A partition receives the parent's discharge on each edge that enters
it and solves no cells outside its extent. Each parent snapshot must correspond
to the same time and physical inputs as the child solve.
"""
from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class FlowPartition:
    receivers: np.ndarray
    local_source: np.ndarray
    parent_inflow: np.ndarray
    # Parent flat source and target indices per incoming edge, upstream Q.
    incoming_edges: tuple


def _validated(receivers, source):
    raw = np.asarray(receivers)
    values = np.asarray(source, dtype=float)
    if raw.ndim != 2 or not raw.size or values.shape != raw.shape:
        raise ValueError('receiver and source must be matching nonempty 2D arrays')
    if not np.issubdtype(raw.dtype, np.integer):
        raise ValueError('receivers must be integer cell indices')
    rows, cols = raw.shape
    count = raw.size
    if np.any(raw < -1) or np.any(raw >= count):
        raise ValueError('receiver outside the graph')
    if not np.isfinite(values).all() or np.any(values < 0):
        raise ValueError('source must be finite and nonnegative')
    edges = raw.astype(np.int64, copy=True).ravel()
    src = np.flatnonzero(edges >= 0)
    dst = edges[src]
    sy, sx = np.divmod(src, cols)
    dy, dx = np.divmod(dst, cols)
    if np.any(np.maximum(np.abs(sy - dy), np.abs(sx - dx)) != 1):
        raise ValueError('each receiver must be a neighbouring cell')
    return edges, values


def accumulate(receivers, source):
    """Accumulate a nonnegative source on an explicitly directed acyclic grid."""
    edges, values = _validated(receivers, source)
    n = len(edges)
    incoming = np.bincount(edges[edges >= 0], minlength=n)
    queue = np.empty(n, dtype=np.int64)
    roots = np.flatnonzero(incoming == 0)
    queue[:len(roots)] = roots
    read, end = 0, len(roots)
    discharge = values.ravel().copy()
    while read < end:
        cell = queue[read]
        read += 1
        dest = edges[cell]
        if dest >= 0:
            discharge[dest] += discharge[cell]
            incoming[dest] -= 1
            if incoming[dest] == 0:
                queue[end] = dest
                end += 1
    if end != n:
        raise ValueError('receivers contain a cycle')
    if not np.isfinite(discharge).all():
        raise ValueError('flow accumulation overflowed')
    return discharge.reshape(values.shape)


def partition(receivers, source, bounds):
    """Create an exact handoff for [y0, y1) x [x0, x1) of one graph snapshot.

    The parent discharge on every entering edge is included once. If a path
    exits and later re-enters the region, its returning discharge is supplied
    by the parent too. To reproduce parent discharge inside the region, use
    ``accumulate(child.receivers, child.local_source + child.parent_inflow)``.
    The child must not also reconstruct runoff from outside the region.
    """
    edges, values = _validated(receivers, source)
    parent_q = accumulate(receivers, values).ravel()
    rows, cols = values.shape
    if len(bounds) != 4 or any(not isinstance(v, (int, np.integer)) for v in bounds):
        raise ValueError('bounds must be four integer coordinates')
    y0, y1, x0, x1 = map(int, bounds)
    if not (0 <= y0 < y1 <= rows and 0 <= x0 < x1 <= cols):
        raise ValueError('bounds must be a nonempty rectangle inside the parent')
    inside = np.zeros((rows, cols), dtype=bool)
    inside[y0:y1, x0:x1] = True
    member = inside.ravel()
    cell_ids = np.flatnonzero(member)
    child_rows, child_cols = y1-y0, x1-x0
    source_y, source_x = np.divmod(cell_ids, cols)
    child_source_ids = (source_y-y0) * child_cols + (source_x-x0)
    child_edges = np.full(child_rows * child_cols, -1, dtype=np.int64)
    valid = edges[cell_ids] >= 0
    internal = valid.copy()
    internal[valid] = member[edges[cell_ids[valid]]]
    destinations = edges[cell_ids[internal]]
    to_y, to_x = np.divmod(destinations, cols)
    child_edges[child_source_ids[internal]] = (to_y-y0) * child_cols + (to_x-x0)
    outside = np.flatnonzero(~member & (edges >= 0))
    entering = outside[member[edges[outside]]]
    destinations = edges[entering]
    to_y, to_x = np.divmod(destinations, cols)
    inflow = np.zeros((child_rows, child_cols), dtype=float)
    np.add.at(inflow, (to_y-y0, to_x-x0), parent_q[entering])
    incoming_edges = tuple((int(a), int(b), float(parent_q[a])) for a, b in zip(entering, destinations))
    return FlowPartition(child_edges.reshape((child_rows, child_cols)), values[y0:y1, x0:x1].copy(),
                         inflow, incoming_edges)
