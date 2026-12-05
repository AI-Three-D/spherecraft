"""Canonical padded solves for a single shared spherical projection.

This prototype requires all source samples and parent boundary information in
advance. The current process uses fixed local rims, not the production planet
authority, and does not yet bridge different projections or cube faces.
"""
from dataclasses import dataclass
from copy import deepcopy
from time import monotonic

import numpy as np

from fixed_reach import FixedReach
from run import IrregularFastscape
from teacher_grid import RIVER, TeacherGrid


@dataclass(frozen=True)
class TileProcessConfig:
    years: int = 100_000
    step_years: int = 500
    incision: float = 1.45e-6
    diffusivity: float = .005
    routing_exponent: float = 7.


class TeacherTileSolver:
    """Build each canonical padded solve from a shared, immutable source grid."""

    def __init__(self, source, layout, config=TileProcessConfig(), on_complete=None):
        # A cache must not combine tiles evaluated against different revisions.
        # Snapshot fields and metadata before the caller can mutate them.
        self.source, self.layout, self.config = deepcopy(source), layout, config
        source = self.source
        if np.any(source.inflow) or np.any(source.lake_receivers >= 0):
            raise ValueError("the experimental tile process cannot route supplied inflow or lake outlets")
        self.on_complete = on_complete
        self.metadata = getattr(source, "meta", None)
        if not self.metadata or any(k not in self.metadata for k in ("lat", "lon", "radius")):
            raise ValueError("source needs shared spherical projection metadata")
        if source.base.shape[0] != source.base.shape[1] or source.base.shape[0] % 2 != 1:
            raise ValueError("source must be an odd-sized square grid")
        if config.years <= 0 or config.step_years <= 0 or config.years % config.step_years:
            raise ValueError("years must be a positive whole number of steps")
        origin = np.asarray(self.metadata.get("originSouthEastM", [0., 0.]), dtype=float) / source.dx
        if not np.isfinite(origin).all() or origin.shape != (2,) or not np.allclose(origin, np.rint(origin), atol=1e-9):
            raise ValueError("source origin must lie on its projection lattice")
        self.source_start = np.rint(origin).astype(int) - (source.base.shape[0] - 1) // 2

    def __call__(self, tile_y, tile_x):
        start = monotonic()
        source, layout = self.source, self.layout
        side = layout.samples_per_side
        world_start = np.array([tile_y, tile_x]) * layout.tile_cells - layout.halo_cells
        local = world_start - self.source_start
        if np.any(local < 0) or np.any(local + side > source.base.shape):
            raise ValueError("shared input does not cover the canonical tile and its halo")
        y, x = map(int, local)
        section = np.s_[y:y + side, x:x + side]
        kind = source.water_kind[section]
        receivers = np.full((side, side), -1, dtype=np.int64)
        width = source.base.shape[1]
        for row, col in np.argwhere(kind == RIVER):
            dest = int(source.river_receivers[y + row, x + col])
            if dest < 0:
                continue
            ry, rx = divmod(dest, width)
            if y <= ry < y + side and x <= rx < x + side:
                receivers[row, col] = (ry - y) * side + rx - x
            elif 0 < row < side - 1 and 0 < col < side - 1:
                raise ValueError("a river receiver exits a tile away from its rim")
        dry_floor = np.where(np.isfinite(source.floor[section]), source.floor[section], np.nan)
        grid = TeacherGrid(source.base[section], source.dx, water_kind=kind,
                           water_level=source.level[section], river_receivers=receivers,
                           dry_floor=dry_floor, runoff=source.rain[section],
                           erodibility=source.erodibility[section], uplift=source.uplift[section],
                           max_cut=source.max_cut[section], max_fill=source.max_fill[section],
                           lake_owner=source.lake_owner[section],lake_owner_namespace=source.lake_owner_namespace)
        centre = (world_start + (side - 1) / 2.) * source.dx
        grid.meta = {**self.metadata, "size": side, "spacing": source.dx,
                     "originSouthEastM": centre.tolist()}
        process = IrregularFastscape(grid, self.config.incision, self.config.diffusivity,
                                     self.config.routing_exponent, mesh_sampling="projection-jittered")
        for _ in range(self.config.years // self.config.step_years):
            process.advance(self.config.step_years, grid.rain)
        result = grid.finish(process.raster_surface())
        if self.on_complete:
            self.on_complete((tile_y, tile_x), monotonic() - start)
        return result.height

    def field(self):
        return FixedReach(self.layout, self)
