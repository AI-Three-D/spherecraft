"""Conservative, explicit sediment delivery over a supplied drainage graph.

This optional local building block accepts a volume already eroded elsewhere;
it does not create water, decide rivers, or infer lake outlets. Wet beds and
fixed boundary heights are untouched. Material reaching a wet terminal or the
window rim leaves this model; material that cannot fit in a dry terminal stays
in the returned inventory. This is an experimental process, not a complete
sediment or coastal model.
"""
from dataclasses import dataclass

import numpy as np

from flow_partition import _validated


@dataclass(frozen=True)
class SedimentResult:
    height: np.ndarray
    deposited_m3: np.ndarray
    held_m3: np.ndarray
    exported_m3: float


@dataclass(frozen=True)
class SedimentConfig:
    max_concentration: float = .001
    reference_slope: float = .02
    max_deposit_m_per_step: float = .5

    def __post_init__(self):
        values = (self.max_concentration, self.reference_slope, self.max_deposit_m_per_step)
        if not np.isfinite(values).all() or self.max_concentration < 0 or self.reference_slope <= 0 or self.max_deposit_m_per_step < 0:
            raise ValueError('invalid sediment configuration')


def deliver_sediment(height, water, water_level, active, receivers, discharge, supply_m3,
                     spacing, years, *, max_concentration=.001, reference_slope=.02,
                     max_deposit_m=.5, height_ceiling=None):
    h = np.asarray(height, dtype=float)
    wet = np.asarray(water, dtype=bool)
    level = np.asarray(water_level, dtype=float)
    movable = np.asarray(active, dtype=bool)
    q = np.asarray(discharge, dtype=float)
    volume = np.asarray(supply_m3, dtype=float)
    if h.ndim != 2 or any(a.shape != h.shape for a in (wet, level, movable, q, volume)):
        raise ValueError('all sediment fields must match the 2D height grid')
    if not np.isfinite(h).all() or not np.isfinite(level[wet]).all() or np.any(movable & wet):
        raise ValueError('terrain, supplied wet stages or active mask are invalid')
    numbers = np.array([spacing,years,max_concentration,reference_slope,max_deposit_m],dtype=float)
    if (not np.isfinite(numbers).all() or spacing <= 0 or years <= 0 or max_concentration < 0 or
            reference_slope <= 0 or max_deposit_m < 0 or not np.isfinite(q).all() or np.any(q < 0)):
        raise ValueError('sediment process parameters and discharge must be finite and nonnegative')
    edges, amount = _validated(receivers, volume)
    n = h.size
    wet_flat, level_flat, movable_flat, q_flat = wet.ravel(), level.ravel(), movable.ravel(), q.ravel()
    source_cells = np.flatnonzero(edges >= 0)
    target_cells = edges[source_cells]
    if np.any(wet_flat[source_cells] & ~wet_flat[target_cells]):
        raise ValueError('supplied wet routes cannot discharge into unowned dry cells')
    dry_sources = source_cells[~wet_flat[source_cells]]
    dry_targets = edges[dry_sources]
    surface = np.where(wet_flat, level_flat, h.ravel())
    if np.any(surface[dry_sources] <= surface[dry_targets]):
        raise ValueError('dry sediment receivers must descend')
    # Never deposit above an existing upstream bed. Protect the immediate
    # shore from an artificial raised rim until a finer bank solver owns it.
    ceiling = np.full(n, np.inf)
    if height_ceiling is not None:
        supplied_ceiling=np.asarray(height_ceiling,dtype=float)
        if (supplied_ceiling.shape!=h.shape or np.isnan(supplied_ceiling).any() or np.isneginf(supplied_ceiling).any() or
            np.any(supplied_ceiling[movable]<h[movable])):
            raise ValueError('invalid sediment height ceiling')
        np.minimum(ceiling,supplied_ceiling.ravel(),out=ceiling)
    to_dry = ~wet_flat[dry_targets]
    np.minimum.at(ceiling, dry_targets[to_dry], surface[dry_sources[to_dry]] - 1e-6)
    shore = np.zeros(h.shape, dtype=bool)
    rows, cols = h.shape
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if not (dy or dx): continue
            sy, ty = slice(max(0,-dy),min(rows,rows-dy)), slice(max(0,dy),min(rows,rows+dy))
            sx, tx = slice(max(0,-dx),min(cols,cols-dx)), slice(max(0,dx),min(cols,cols+dx))
            shore[ty,tx] |= wet[sy,sx]
    ceiling[shore.ravel()] = h.ravel()[shore.ravel()]
    incoming = np.bincount(edges[edges >= 0], minlength=n)
    queue = np.empty(n,dtype=np.int64)
    roots = np.flatnonzero(incoming == 0)
    queue[:len(roots)] = roots
    read,end = 0,len(roots)
    while read < end:
        c = queue[read]; read += 1
        to = edges[c]
        if to >= 0:
            incoming[to] -= 1
            if incoming[to] == 0: queue[end] = to; end += 1
    if end != n: raise ValueError('sediment receivers contain a cycle')
    # A private copy makes the function transactional even for invalid input.
    out = h.copy().ravel()
    supply = amount.ravel().copy()
    deposited = np.zeros(n)
    held = np.zeros(n)
    cols = h.shape[1]
    cell_area = spacing**2
    exported = 0.
    for c in queue:
        available, to = supply[c], edges[c]
        if wet_flat[c]:
            if to >= 0: supply[to] += available
            else: exported += available
            continue
        if not movable_flat[c]:
            exported += available
            continue
        capacity = 0.
        if to >= 0:
            y,x = divmod(int(c),cols); ty,tx = divmod(int(to),cols)
            dist = spacing*np.hypot(y-ty,x-tx)
            downstream = level_flat[to] if wet_flat[to] else out[to]
            slope = max((out[c]-downstream)/dist,0.)
            capacity = max_concentration*q_flat[c]*years*slope/(slope+reference_slope)
        space = max(0., ceiling[c]-out[c]) * cell_area
        deposit = min(max(0.,available-capacity), max_deposit_m*cell_area, space)
        previous=out[c]
        proposed=min(ceiling[c],previous+deposit/cell_area)
        actual=max(0.,(proposed-previous)*cell_area)
        # Rounding the height up can otherwise exceed the available material
        # or a configured deposition cap by one representable height step.
        if actual>deposit:
            proposed=np.nextafter(proposed,previous)
            actual=max(0.,(proposed-previous)*cell_area)
        out[c]=proposed
        deposited[c] = actual
        remainder = available-actual
        if to >= 0: supply[to] += remainder
        else: held[c] = remainder
    if not np.isfinite(out).all() or not np.isfinite(deposited).all() or not np.isfinite(held).all() or not np.isfinite(exported):
        raise ValueError('sediment transport overflowed')
    if not np.isclose(deposited.sum()+held.sum()+exported, amount.sum(), rtol=1e-12, atol=1e-8):
        raise RuntimeError('sediment budget did not balance')
    return SedimentResult(out.reshape(h.shape), deposited.reshape(h.shape), held.reshape(h.shape), float(exported))
