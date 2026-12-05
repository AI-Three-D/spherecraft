import unittest

import numpy as np

from run import Fastscape, IrregularFastscape, Sediment
from teacher_grid import LAND, LAKE, OCEAN, RIVER, TeacherGrid


class TeacherGridTests(unittest.TestCase):
    def test_explicit_cut_and_fill_limits_bound_active_output(self):
        h=np.full((7,7),20.);kind=np.zeros(h.shape,dtype=np.uint8)
        kind[3,3]=LAKE;h[3,3]=10.
        grid=TeacherGrid(h,4.,water_kind=kind,water_level=12.,max_cut=3.,max_fill=2.)
        self.assertEqual(grid.max_change_m,3.)
        out=h.copy();out[1,1]=-100.;out[1,2]=100.;out[3,3]=0.;grid.constrain(out)
        self.assertEqual(out[1,1],17.);self.assertEqual(out[1,2],22.)
        self.assertEqual(out[3,3],10.);grid.finish(out)
        bad=out.copy();bad[1,2]=22.01
        with self.assertRaisesRegex(ValueError,'ceiling'):
            grid.finish(bad)
        self.assertIsNone(TeacherGrid(h,4.,max_cut=3.).max_change_m)
        for kwargs in ({'max_cut':-1.},{'max_fill':float('nan')}):
            with self.assertRaisesRegex(ValueError,'nonnegative'):
                TeacherGrid(h,4.,**kwargs)

    def test_raster_process_does_not_route_using_uplift_beyond_the_fill_limit(self):
        y,x=np.mgrid[:9,:9];h=100.+x+y
        a=TeacherGrid(h,64.,runoff=1.,uplift=0.,max_cut=10.,max_fill=0.)
        b=TeacherGrid(h,64.,runoff=1.,uplift=.1,max_cut=10.,max_fill=0.)
        first=Fastscape(a,1.45e-6,0.,7.);second=Fastscape(b,1.45e-6,0.,7.)
        first.advance(500.,a.rain);second.advance(500.,b.rain)
        np.testing.assert_array_equal(first.height,second.height)

    def test_spatial_change_limits_are_copied_and_validate_overflow(self):
        h=np.full((7,7),20.);cut=np.full(h.shape,3.);fill=np.full(h.shape,2.)
        cut[2,2]=.25;fill[3,3]=.5
        grid=TeacherGrid(h,4.,max_cut=cut,max_fill=fill)
        cut[:]=100.;fill[:]=100.
        result=h.copy();result[2,2]=0.;result[3,3]=100.;grid.constrain(result)
        self.assertEqual(result[2,2],19.75);self.assertEqual(result[3,3],20.5)
        self.assertEqual(grid.max_change_m,3.)
        with self.assertRaisesRegex(ValueError,'overflows'):
            TeacherGrid(np.full((3,3),1e308),4.,max_fill=1e308)

    def test_stable_lake_owners_are_scoped_and_preserved(self):
        h=np.full((7,7),20.);kind=np.zeros(h.shape,dtype=np.uint8);kind[3,3]=LAKE;h[3,3]=10.
        owners=np.zeros(h.shape,dtype=np.uint32);owners[3,3]=283
        grid=TeacherGrid(h,4.,water_kind=kind,water_level=12.,lake_owner=owners,lake_owner_namespace='a'*64)
        owners[3,3]=0
        result=grid.finish(grid.base)
        self.assertEqual(result.lake_owner[3,3],283)
        self.assertEqual(result.lake_owner_namespace,'a'*64)
        with self.assertRaisesRegex(ValueError,'namespace'):
            TeacherGrid(h,4.,water_kind=kind,water_level=12.,lake_owner=result.lake_owner)
        bad=result.lake_owner.copy();bad[2,2]=5
        with self.assertRaisesRegex(ValueError,'only on lake'):
            TeacherGrid(h,4.,water_kind=kind,water_level=12.,lake_owner=bad,lake_owner_namespace='a'*64)

    def test_other_reference_processes_reject_limits_they_cannot_enforce_internally(self):
        grid=TeacherGrid(np.full((9,9),10.),64.,max_cut=3.,max_fill=2.)
        with self.assertRaisesRegex(ValueError,'irregular.*limits internally'):
            IrregularFastscape(grid,1e-6,.005,7.)
        with self.assertRaisesRegex(ValueError,'SPACE.*limits internally'):
            Sediment(grid,1e-6,.005,1.,'landlab')

    def test_dry_terrain_shapes_stay_dry_through_real_erosion(self):
        y, x = np.mgrid[-1:1:33j, -1:1:49j]
        examples = {
            "flat": np.full_like(x, -20.),
            "slope": -20. + 120. * x + 30. * y,
            "peak": -20. + 900. * np.exp(-7. * (x*x + y*y)),
            "closed_basin": 200. * (x*x + y*y) - 50.,
        }
        for name, height in examples.items():
            with self.subTest(name=name):
                terrain = TeacherGrid(height, 64., runoff=1.)
                process = Fastscape(terrain, 1.45e-6, .005, 7.)
                for _ in range(4):
                    process.advance(500., terrain.rain)
                result = terrain.finish(process.height)
                self.assertEqual(result.height.shape, height.shape)
                self.assertTrue(np.isfinite(result.height).all())
                self.assertFalse(result.water_kind.any())
                self.assertTrue(np.isnan(result.water_level).all())
                np.testing.assert_array_equal(result.height[terrain.rim], height[terrain.rim])

    def test_caller_owned_water_and_dry_floor_are_preserved(self):
        height = np.full((33, 49), 200.)
        kind = np.zeros(height.shape, dtype=np.uint8)
        kind[12:16, 10:15] = LAKE
        kind[22, :25] = RIVER
        kind[0:2, 0:4] = OCEAN
        height[kind == LAKE] = 100.
        height[22, :25] = 50. + np.arange(25)
        height[kind == OCEAN] = 110.
        level = np.full(height.shape, np.nan)
        level[kind != LAND] = height[kind != LAND] + 5.
        receivers = np.full(height.shape, -1, dtype=np.int64)
        receivers[22, 1:25] = 22 * height.shape[1] + np.arange(24)
        floor = np.full(height.shape, np.nan)
        floor[10:12, 10:15] = height[10:12, 10:15] - .1
        terrain = TeacherGrid(height, 64., water_kind=kind, water_level=level,
                              river_receivers=receivers, dry_floor=floor, runoff=1., uplift=.00001)
        process = Fastscape(terrain, 1.45e-6, .005, 7.)
        for _ in range(4):
            process.advance(500., terrain.rain)
        result = terrain.finish(process.height)
        np.testing.assert_array_equal(result.water_kind, kind)
        np.testing.assert_array_equal(result.water_level[kind != LAND], level[kind != LAND])
        np.testing.assert_array_equal(result.height[kind != LAND], height[kind != LAND])
        np.testing.assert_array_equal(result.river_receivers, receivers)
        self.assertTrue(np.all(result.height[10:12, 10:15] >= floor[10:12, 10:15]))
        self.assertTrue(np.isnan(result.water_level[kind == LAND]).all())

    def test_invalid_or_inconsistent_inputs_are_rejected(self):
        height = np.ones((5, 6))
        with self.assertRaisesRegex(ValueError, "finite two-dimensional"):
            TeacherGrid([[float("nan")]], 1.)
        with self.assertRaisesRegex(ValueError, "positive"):
            TeacherGrid(height, 0.)
        with self.assertRaisesRegex(ValueError, "unknown water type"):
            TeacherGrid(height, 1., water_kind=4)
        with self.assertRaisesRegex(ValueError, "finite level"):
            TeacherGrid(height, 1., water_kind=LAKE)
        with self.assertRaisesRegex(ValueError, "above its water level"):
            TeacherGrid(height, 1., water_kind=RIVER, water_level=0.)
        with self.assertRaisesRegex(ValueError, "already below"):
            TeacherGrid(height, 1., dry_floor=2.)
        with self.assertRaisesRegex(ValueError, "nonnegative"):
            TeacherGrid(height, 1., runoff=-1.)
        with self.assertRaisesRegex(ValueError, "grid's shape"):
            TeacherGrid(height, 1., uplift=np.zeros((5, 5)))

    def test_river_routing_rejects_unowned_uphill_disconnected_and_cyclic_water(self):
        height = np.zeros((5, 6))
        kind = np.zeros(height.shape, dtype=np.uint8)
        kind[2, :3] = RIVER
        level = np.ones(height.shape)
        receivers = np.full(height.shape, -1, dtype=np.int64)
        receivers[2, 1] = 12
        receivers[2, 2] = 13
        with self.assertRaisesRegex(ValueError, "explicit downstream"):
            TeacherGrid(height, 1., water_kind=kind, water_level=level)
        uphill = level.copy()
        uphill[2, 1] = 1.05
        with self.assertRaisesRegex(ValueError, "rises"):
            TeacherGrid(height, 1., water_kind=kind, water_level=uphill, river_receivers=receivers)
        disconnected = receivers.copy()
        disconnected[2, 2] = 20
        with self.assertRaisesRegex(ValueError, "neighbouring wet"):
            TeacherGrid(height, 1., water_kind=kind, water_level=level, river_receivers=disconnected)
        cycle = receivers.copy()
        cycle[2, 1] = 14
        with self.assertRaisesRegex(ValueError, "cycle"):
            TeacherGrid(height, 1., water_kind=kind, water_level=level, river_receivers=cycle)
        interior_end = receivers.copy()
        interior_end[2, 2] = -1
        with self.assertRaisesRegex(ValueError, "interior terrain"):
            TeacherGrid(height, 1., water_kind=kind, water_level=level, river_receivers=interior_end)

    def test_finish_rejects_changed_water_or_unmet_floor(self):
        height = np.ones((5, 6)) * 6.
        kinds = np.zeros(height.shape, dtype=np.uint8)
        kinds[2, 2] = LAKE
        height[2, 2] = 3.
        floor = np.full(height.shape, np.nan)
        floor[2, 3] = 2.
        terrain = TeacherGrid(height, 1., water_kind=kinds, water_level=4., dry_floor=floor)
        altered = height.copy()
        altered[2, 2] -= .01
        with self.assertRaisesRegex(ValueError, "fixed water bed"):
            terrain.finish(altered)
        altered = height.copy()
        altered[2, 3] = 1.
        with self.assertRaisesRegex(ValueError, "dry-land floor"):
            terrain.finish(altered)
        altered = height.copy()
        altered[1, 2] = 3.5
        with self.assertRaisesRegex(ValueError, "dry-land floor"):
            terrain.finish(altered)

    def test_preexisting_low_bank_is_reported_and_not_raised_or_lowered(self):
        height = np.full((5, 6), 5.)
        kind = np.zeros(height.shape, dtype=np.uint8)
        kind[2, 2] = LAKE
        height[2, 2] = 1.
        height[1, 3] = 3.5
        terrain = TeacherGrid(height, 1., water_kind=kind, water_level=4.)
        self.assertTrue(terrain.preexisting_bank_conflicts[1, 3])
        eroded = height.copy()
        eroded[1, 3] = 3.
        terrain.constrain(eroded)
        result = terrain.finish(eroded)
        self.assertEqual(result.height[1, 3], height[1, 3])
        self.assertTrue(result.preexisting_bank_conflicts[1, 3])
        np.testing.assert_array_equal(result.water_kind, kind)

    def test_lake_routes_reject_cycles_and_unowned_cells(self):
        height = np.zeros((5, 5))
        kind = np.zeros(height.shape, dtype=np.uint8)
        kind[2, 1] = LAKE
        kind[2, 2] = RIVER
        river = np.full(height.shape, -1, dtype=int)
        river[2, 2] = 11
        lake = np.full(height.shape, -1, dtype=int)
        lake[2, 1] = 12
        with self.assertRaisesRegex(ValueError, "cycle"):
            TeacherGrid(height, 1., water_kind=kind, water_level=1.,
                        river_receivers=river, lake_receivers=lake)
        lake[2, 1] = -1
        lake[0, 0] = 11
        with self.assertRaisesRegex(ValueError, "only be assigned"):
            TeacherGrid(height, 1., water_kind=kind, water_level=1.,
                        river_receivers=river, lake_receivers=lake)
        with self.assertRaisesRegex(ValueError, "inflow.*nonnegative"):
            TeacherGrid(height, 1., inflow=-1.)
        river[0, 0] = 1
        lake[0, 0] = -1
        with self.assertRaisesRegex(ValueError, "only be assigned"):
            TeacherGrid(height, 1., water_kind=kind, water_level=1.,
                        river_receivers=river, lake_receivers=lake)


if __name__ == "__main__":
    unittest.main()
