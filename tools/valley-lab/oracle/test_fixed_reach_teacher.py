import unittest

import numpy as np

from fixed_reach import FixedReachLayout
from fixed_reach_teacher import TeacherTileSolver, TileProcessConfig
from teacher_grid import LAKE, RIVER, TeacherGrid


class FixedReachTeacherTests(unittest.TestCase):
    def make_source(self):
        n = 129
        y, x = np.mgrid[:n, :n]
        height = 100. + .1*x + .05*y
        kinds = np.zeros((n, n), dtype=np.uint8)
        kinds[63:66, 63:66] = LAKE
        height[63:66, 63:66] = 80.
        levels = np.full((n, n), np.nan)
        levels[kinds == LAKE] = 90.
        grid = TeacherGrid(height, 64., water_kind=kinds, water_level=levels, runoff=1.)
        grid.meta = {"lat": -7.9, "lon": 160.4, "radius": 131072., "originSouthEastM": [0, 0]}
        return grid

    def test_independent_canonical_solves_agree_and_keep_lake_beds(self):
        source = self.make_source()
        layout = FixedReachLayout(tile_cells=8, halo_cells=8, blend_cells=2)
        config = TileProcessConfig(years=1000, step_years=500)
        a = TeacherTileSolver(source, layout, config).field()
        b = TeacherTileSolver(source, layout, config).field()
        y, x = np.mgrid[-8:9, -8:9]
        first = a.evaluate(y, x)
        second = b.evaluate(y, x)
        np.testing.assert_array_equal(first, second)
        np.testing.assert_allclose(first[7:10, 7:10], 80., rtol=0, atol=1e-12)
        self.assertTrue(np.isfinite(first).all())

    def test_insufficient_parent_halo_is_an_error(self):
        source = self.make_source()
        layout = FixedReachLayout(tile_cells=8, halo_cells=8, blend_cells=2)
        field = TeacherTileSolver(source, layout, TileProcessConfig(years=500, step_years=500)).field()
        with self.assertRaisesRegex(ValueError, "does not cover"):
            field.evaluate(500, 500)

    def test_supplied_river_can_cross_a_canonical_tile_boundary(self):
        n = 129
        height = np.full((n, n), 100.)
        kinds = np.zeros((n, n), dtype=np.uint8)
        kinds[64, :] = RIVER
        levels = np.full((n, n), np.nan)
        levels[64, :] = 30. + .05 * np.arange(n)
        height[64, :] = levels[64, :] - 1.
        receivers = np.full((n, n), -1, dtype=np.int64)
        receivers[64, 1:] = 64 * n + np.arange(n - 1)
        source = TeacherGrid(height, 64., water_kind=kinds, water_level=levels,
                             river_receivers=receivers, runoff=1.)
        source.meta = {"lat": -7.9, "lon": 160.4, "radius": 131072., "originSouthEastM": [0, 0]}
        layout = FixedReachLayout(tile_cells=8, halo_cells=8, blend_cells=2)
        field = TeacherTileSolver(source, layout, TileProcessConfig(years=500, step_years=500)).field()
        x = np.arange(-8, 9)
        np.testing.assert_allclose(field.evaluate(np.zeros_like(x), x), height[64, 56:73], rtol=0, atol=1e-12)

    def test_tile_process_snapshots_mutable_inputs_before_any_solves(self):
        source = self.make_source()
        layout = FixedReachLayout(tile_cells=8, halo_cells=8, blend_cells=2)
        config = TileProcessConfig(years=500, step_years=500)
        field = TeacherTileSolver(source, layout, config).field()
        reference = TeacherTileSolver(source, layout, config).field()
        source.rain[:] = 100.
        source.meta["lat"] = 40.
        np.testing.assert_array_equal(field.evaluate([1, 10], [1, 10]), reference.evaluate([1, 10], [1, 10]))

    def test_unsupported_parent_inflow_is_rejected_instead_of_discarded(self):
        source = self.make_source()
        source.inflow[10, 10] = 1.
        with self.assertRaisesRegex(ValueError, "cannot route supplied inflow"):
            TeacherTileSolver(source, FixedReachLayout(8, 8, 2))

    def test_irregular_tile_rejects_bounds_it_cannot_enforce_internally(self):
        original=self.make_source()
        source=TeacherGrid(original.base,original.dx,water_kind=original.water_kind,water_level=original.level,
                           runoff=1.,max_cut=3.,max_fill=2.)
        source.meta=original.meta.copy()
        field=TeacherTileSolver(source,FixedReachLayout(8,8,2),TileProcessConfig(years=500,step_years=500)).field()
        with self.assertRaisesRegex(ValueError,'irregular.*limits internally'):
            field.evaluate(0,0)


if __name__ == "__main__":
    unittest.main()
