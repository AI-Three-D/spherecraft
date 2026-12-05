"""Deterministic blending of canonical padded terrain solves on a shared lattice.

This is a local experimental building block. The caller owns the source,
projection, solver settings and boundary authority. In particular, matching
overlap samples does not prove that rivers or adjacent LODs are consistent.
"""
from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class FixedReachLayout:
    tile_cells: int
    halo_cells: int
    blend_cells: int

    def __post_init__(self):
        values = (self.tile_cells, self.halo_cells, self.blend_cells)
        if any(not isinstance(value, int) or value <= 0 for value in values):
            raise ValueError("tile, halo and blend sizes must be positive integers")
        if 2 * self.blend_cells >= self.tile_cells or self.halo_cells <= self.blend_cells:
            raise ValueError("blend must fit inside the tile and leave a halo")

    @property
    def samples_per_side(self):
        return self.tile_cells + 2 * self.halo_cells + 1


def _smootherstep(value):
    t = np.clip(value, 0., 1.)
    return t*t*t * (t * (t * 6. - 15.) + 10.)


class FixedReach:
    """Evaluate world-lattice samples from cached canonical tile solves.

    ``solve(tile_y, tile_x)`` must deterministically return a finite square
    array of ``layout.samples_per_side`` values, starting ``halo_cells``
    lattice steps before that canonical tile. The cache belongs to this
    instance, so it cannot silently reuse a solve for different input data.
    """

    def __init__(self, layout, solve):
        self.layout = layout
        self.solve = solve
        self.cache = {}

    def _tile(self, y, x):
        key = (int(y), int(x))
        if key not in self.cache:
            tile = np.array(self.solve(*key), dtype=np.float64, copy=True)
            side = self.layout.samples_per_side
            if tile.shape != (side, side) or not np.isfinite(tile).all():
                raise ValueError("the canonical solve returned an invalid tile")
            tile.setflags(write=False)
            self.cache[key] = tile
        return self.cache[key]

    def _weights(self, coordinate):
        tile, blend = self.layout.tile_cells, self.layout.blend_cells
        owner = np.floor_divide(coordinate, tile)
        offset = coordinate - owner * tile
        low = offset < blend
        high = offset > tile - blend
        neighbour = owner + np.where(low, -1, 1)
        other = np.where(low, 1. - _smootherstep((offset + blend) / (2 * blend)),
                         np.where(high, _smootherstep((offset - tile + blend) / (2 * blend)), 0.))
        return ((owner, 1. - other), (neighbour, other))

    def evaluate(self, y, x):
        y, x = np.broadcast_arrays(np.asarray(y), np.asarray(x))
        if (not np.isfinite(y).all() or not np.isfinite(x).all() or
                np.any(y != np.floor(y)) or np.any(x != np.floor(x))):
            raise ValueError("queries must be finite integer lattice positions")
        shape = y.shape
        y, x = y.astype(np.int64).ravel(), x.astype(np.int64).ravel()
        out = np.zeros(y.size, dtype=np.float64)
        tile_cells, halo = self.layout.tile_cells, self.layout.halo_cells
        for tile_y, wy in self._weights(y):
            for tile_x, wx in self._weights(x):
                weight = wy * wx
                active = np.flatnonzero(weight > 0.)
                if not active.size:
                    continue
                keys = np.column_stack((tile_y[active], tile_x[active]))
                for key in np.unique(keys, axis=0):
                    selected = active[np.all(keys == key, axis=1)]
                    iy = y[selected] - key[0] * tile_cells + halo
                    ix = x[selected] - key[1] * tile_cells + halo
                    out[selected] += weight[selected] * self._tile(*key)[iy, ix]
        return out.reshape(shape)
