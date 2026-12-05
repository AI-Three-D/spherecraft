"""Explicit grid inputs for terrain-teacher experiments.

Open water is an input owned by the caller. Internal drainage may route across
depressions, but this object never turns them into lakes or river surfaces.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np


LAND, LAKE, OCEAN, RIVER = range(4)


def _field(value, shape, name, *, default=None):
    if value is None:
        value = default
    data = np.asarray(value, dtype=np.float64)
    if data.ndim == 0:
        data = np.full(shape, data, dtype=np.float64)
    elif data.shape == shape:
        data = data.copy()
    else:
        raise ValueError(f"{name} must be a scalar or have the height grid's shape")
    return data


@dataclass(frozen=True)
class TeacherResult:
    height: np.ndarray
    water_kind: np.ndarray
    water_level: np.ndarray
    river_receivers: np.ndarray
    lake_receivers: np.ndarray
    preexisting_bank_conflicts: np.ndarray
    lake_owner: np.ndarray
    lake_owner_namespace: str | None


class TeacherGrid:
    """A square-cell raster plus caller-owned water and process inputs.

    ``water_kind`` is LAND, LAKE, OCEAN or RIVER per cell. ``water_level``
    is required at wet cells and ignored elsewhere. No sea level or lake is
    inferred from elevation. ``dry_floor`` optionally sets a minimum dry-land
    height, for example inside an authored lake's protected containment area;
    NaN means no constraint. Boundary elevations and supplied wet beds are
    held fixed. Supplied river cells require a downstream receiver per cell:
    a neighbouring wet cell, or -1 at a grid boundary. Stages cannot rise by
    more than 4 cm downstream, and receiver chains cannot cycle. Dry neighbours
    of water cannot be eroded below its stage. If the input already has a lower
    neighbour, its elevation is protected and the conflict is reported; no new
    bank is raised. Optional ``lake_receivers`` connect lake cells to adjacent
    supplied wet cells; -1 represents an explicit terminal, including a closed
    lake. No outlet is inferred. ``inflow`` is the discharge per cell supplied
    by the parent, in cubic metres per year; runoff is terrestrial runoff in
    metres per year and is not applied on supplied water. Rainfall, evaporation
    and storage on an existing lake or river require a separate water budget;
    nonnegative supplied discharge can enter through ``inflow``. Deficits and
    changing storage are not represented by this grid.
    Runoff, inflow, erodibility and uplift can be scalar or grid fields. These inputs
    prescribe a routing graph, not lake storage or an evolving water level.
    Optional ``max_cut`` and ``max_fill`` bound change relative to the input;
    they can be scalar or grid fields, with positive infinity meaning unbounded.
    Both limits are needed for a finite global correction-halo bound.
    Optional ``lake_owner`` assigns stable nonzero IDs to sampled lake cells;
    zero is unknown. A supplied ID requires the SHA-256 namespace of the
    water registry that defines it. Ownership does not establish an outlet.

    The class supplies the interface used by the lab's Fastscape process.
    Routing a grid independently at its rim is only an experiment: production
    windows still need boundary information from the shared parent solve.
    """

    def __init__(self, height, spacing, *, water_kind=None, water_level=None,
                 river_receivers=None, lake_receivers=None, dry_floor=None, runoff=0.,
                 inflow=0., erodibility=1., uplift=0., max_cut=None, max_fill=None,
                 lake_owner=None, lake_owner_namespace=None):
        initial = np.asarray(height, dtype=np.float64)
        if initial.ndim != 2 or min(initial.shape) < 3 or not np.isfinite(initial).all():
            raise ValueError("height must be a finite two-dimensional grid at least 3 by 3")
        self.dx = float(spacing)
        if not np.isfinite(self.dx) or self.dx <= 0:
            raise ValueError("spacing must be finite and positive")
        self.base = initial.copy()
        shape = self.base.shape

        kinds = _field(water_kind, shape, "water_kind", default=LAND)
        if not np.isfinite(kinds).all() or not np.isin(kinds, (LAND, LAKE, OCEAN, RIVER)).all():
            raise ValueError("water_kind contains an unknown water type")
        self.water_kind = kinds.astype(np.uint8)
        self.lake = self.water_kind == LAKE
        self.ocean = self.water_kind == OCEAN
        self.river = self.water_kind == RIVER
        self.water = self.water_kind != LAND
        owners=_field(lake_owner,shape,'lake_owner',default=0)
        if (not np.isfinite(owners).all() or np.any(owners!=np.floor(owners)) or np.any(owners<0) or
            np.any(owners>np.iinfo(np.uint32).max) or np.any(owners[~self.lake]!=0)):
            raise ValueError('lake_owner must contain nonnegative integer IDs only on lake cells')
        if lake_owner_namespace is not None and (not isinstance(lake_owner_namespace,str) or len(lake_owner_namespace)!=64 or
            any(c not in '0123456789abcdef' for c in lake_owner_namespace)):
            raise ValueError('invalid lake owner namespace')
        if np.any(owners) and lake_owner_namespace is None:raise ValueError('lake owner IDs require a registry namespace')
        self.lake_owner=owners.astype(np.uint32);self.lake_owner_namespace=lake_owner_namespace
        levels = _field(water_level, shape, "water_level", default=np.nan)
        if not np.isfinite(levels[self.water]).all():
            raise ValueError("every supplied water cell needs a finite level")
        if np.any(self.base[self.water] > levels[self.water]):
            raise ValueError("a supplied water bed cannot be above its water level")
        self.level = np.where(self.water, levels, np.nan)
        self.river_receivers, self.lake_receivers = self._validate_water_routes(river_receivers, lake_receivers)
        self.bank_minimum = self._bank_minimum()
        self.preexisting_bank_conflicts = ~self.water & (self.base < self.bank_minimum)

        floor = _field(dry_floor, shape, "dry_floor", default=np.nan)
        if np.isinf(floor).any():
            raise ValueError("dry_floor must contain finite values or NaN")
        supplied_floor = np.where(np.isnan(floor), -np.inf, floor)
        if np.any(self.base[~self.water] < supplied_floor[~self.water]):
            raise ValueError("dry terrain is already below its supplied floor")
        # Do not raise an existing low bank. It can be diagnosed separately,
        # while the teacher is prevented from lowering it further.
        self.floor = np.maximum(supplied_floor, np.minimum(self.base, self.bank_minimum))
        self.max_cut = _field(max_cut, shape, 'max_cut', default=np.inf)
        self.max_fill = _field(max_fill, shape, 'max_fill', default=np.inf)
        for name in ('max_cut','max_fill'):
            limit=getattr(self,name)
            if np.isnan(limit).any() or np.any(limit<0):raise ValueError(f'{name} must be nonnegative or positive infinity')
        with np.errstate(over='ignore',invalid='ignore'):
            bounded_floor=self.base-self.max_cut
            self.ceiling=self.base+self.max_fill
        if (np.any(np.isfinite(self.max_cut)&~np.isfinite(bounded_floor)) or
            np.any(np.isfinite(self.max_fill)&~np.isfinite(self.ceiling))):
            raise ValueError('terrain change limit overflows')
        self.floor=np.maximum(self.floor,bounded_floor)

        self.rain = _field(runoff, shape, "runoff")
        self.inflow = _field(inflow, shape, "inflow")
        self.erodibility = _field(erodibility, shape, "erodibility")
        self.uplift = _field(uplift, shape, "uplift")
        for name in ("rain", "inflow", "erodibility", "uplift"):
            data = getattr(self, name)
            if not np.isfinite(data).all() or np.any(data < 0):
                raise ValueError(f"{name} must be finite and nonnegative")

        self.rim = np.zeros(shape, dtype=bool)
        self.rim[[0, -1], :] = True
        self.rim[:, [0, -1]] = True
        self.active = ~(self.rim | self.water)
        self.rain[self.water | self.rim] = 0
        self.uplift[~self.active] = 0
        self.strata_offset = self.strata_strength = None
        self.relief = self.creep_scale = self.critical_slope = None
        for array in (self.base, self.water_kind, self.lake, self.ocean, self.river,
                      self.water, self.level, self.river_receivers, self.lake_receivers, self.bank_minimum,
                      self.lake_owner, self.preexisting_bank_conflicts, self.floor, self.ceiling, self.max_cut, self.max_fill, self.rim):
            array.setflags(write=False)

    @property
    def max_change_m(self):
        """Finite input-relative bound on active terrain, or None if unbounded."""
        if not self.active.any():return 0.
        cut,fill=self.max_cut[self.active],self.max_fill[self.active]
        if not np.isfinite(cut).all() or not np.isfinite(fill).all():return None
        return float(max(np.max(cut),np.max(fill)))

    def _bank_minimum(self):
        """Conservative eight-neighbour check at this grid's sample pitch."""
        rows, cols = self.base.shape
        required = np.full((rows, cols), -np.inf)
        wet_stage = np.where(self.water, self.level - .04, -np.inf)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if not (dy or dx):
                    continue
                src_y, dst_y = slice(max(0, -dy), min(rows, rows - dy)), slice(max(0, dy), min(rows, rows + dy))
                src_x, dst_x = slice(max(0, -dx), min(cols, cols - dx)), slice(max(0, dx), min(cols, cols + dx))
                np.maximum(required[dst_y, dst_x], wet_stage[src_y, src_x], out=required[dst_y, dst_x])
        return required

    def _validate_water_routes(self, receivers, lake_receivers):
        shape = self.base.shape
        if receivers is None:
            if self.river.any():
                raise ValueError("river cells require explicit downstream receivers")
        def checked(value, name):
            raw = _field(value, shape, name, default=-1)
            if not np.isfinite(raw).all() or np.any(raw != np.floor(raw)):
                raise ValueError(f"{name} must contain integer cell indices")
            if np.any(raw < -1) or np.any(raw >= self.base.size):
                raise ValueError(f"a {name} receiver is outside the grid")
            return raw.astype(np.int64)

        downstream = checked(receivers, "river_receivers")
        lakes = checked(lake_receivers, "lake_receivers")
        if np.any(downstream[~self.river] != -1):
            raise ValueError("river_receivers may only be assigned to river cells")
        if np.any(lakes[~self.lake] != -1):
            raise ValueError("lake_receivers may only be assigned to lake cells")
        width = shape[1]
        kinds, levels = self.water_kind.ravel(), self.level.ravel()
        edges = np.where(self.lake, lakes, np.where(self.river, downstream, -1)).ravel()
        for c in np.flatnonzero(self.river | self.lake):
            to = edges[c]
            y, x = divmod(int(c), width)
            if to < 0:
                if kinds[c] == RIVER and 0 < y < shape[0] - 1 and 0 < x < width - 1:
                    raise ValueError("a river cannot end on dry interior terrain")
                continue
            ty, tx = divmod(int(to), width)
            if max(abs(y - ty), abs(x - tx)) != 1 or kinds[to] == LAND:
                raise ValueError("a water receiver must be a neighbouring wet cell")
            if levels[to] > levels[c] + .04:
                raise ValueError("a water stage rises by more than 4 cm downstream")
        state = np.zeros(self.base.size, dtype=np.uint8)
        for source in np.flatnonzero(self.river | self.lake):
            path = []
            c = int(source)
            while c >= 0 and kinds[c] in (RIVER, LAKE) and state[c] == 0:
                state[c] = 1
                path.append(c)
                c = int(edges[c])
            if c >= 0 and kinds[c] in (RIVER, LAKE) and state[c] == 1:
                raise ValueError("water receivers contain a cycle")
            state[path] = 2
        return downstream, lakes

    def constrain(self, height):
        """Restore fixed beds and boundaries; respect explicit dry floors."""
        if height.shape != self.base.shape:
            raise ValueError("height has the wrong shape")
        np.maximum(height, self.floor, out=height, where=self.active)
        np.minimum(height, self.ceiling, out=height, where=self.active)
        height[~self.active] = self.base[~self.active]

    def finish(self, height):
        """Return the terrain with the exact water owned by the input."""
        height = np.asarray(height, dtype=np.float64)
        if height.shape != self.base.shape or not np.isfinite(height).all():
            raise ValueError("output height must be a finite grid matching the input")
        if not np.array_equal(height[~self.active], self.base[~self.active]):
            raise ValueError("output changed a fixed water bed or boundary")
        if np.any(height[self.active] < self.floor[self.active]):
            raise ValueError("output crossed a supplied dry-land floor")
        if np.any(height[self.active] > self.ceiling[self.active]):
            raise ValueError("output crossed a supplied dry-land ceiling")
        return TeacherResult(height.copy(), self.water_kind.copy(), self.level.copy(),
                             self.river_receivers.copy(), self.lake_receivers.copy(),
                             self.preexisting_bank_conflicts.copy(),self.lake_owner.copy(),self.lake_owner_namespace)
