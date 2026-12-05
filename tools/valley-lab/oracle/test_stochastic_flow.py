import unittest

import numpy as np

from stochastic_flow import StochasticFlow
from teacher_grid import LAKE, RIVER, TeacherGrid
from flow_partition import accumulate, partition
from sediment_flux import SedimentConfig


class StochasticFlowTests(unittest.TestCase):
    def grid(self, height, **kwargs):
        grid = TeacherGrid(height, 64., **kwargs)
        grid.meta = {"lat": -7., "lon": 160., "radius": 131072., "originSouthEastM": [0, 0]}
        return grid

    def test_flat_dry_input_does_not_gain_water_or_relief(self):
        grid = self.grid(np.full((17, 17), -20.), runoff=0.)
        flow = StochasticFlow(grid, 1.45e-6, .005)
        flow.advance(500.)
        result = grid.finish(flow.height)
        np.testing.assert_array_equal(result.height, grid.base)
        self.assertFalse(result.water_kind.any())
        self.assertTrue(np.all(flow.receiver == -1))

    def test_routing_is_downhill_and_conserves_accumulated_runoff(self):
        y, x = np.mgrid[:17, :17]
        grid = self.grid(100. + 3.*x + y, runoff=1.)
        flow = StochasticFlow(grid, 1.45e-6, .005)
        flow.route()
        active = np.flatnonzero(flow.receiver >= 0)
        z = flow.last_surface.ravel()
        self.assertTrue(np.all(z[flow.receiver[active]] < z[active]))
        sinks = flow.receiver < 0
        self.assertAlmostEqual(float(flow.discharge[sinks].sum()), float(grid.rain.sum() * grid.dx**2))
        flow.advance(500.)
        self.assertTrue(np.isfinite(grid.finish(flow.height).height).all())

    def test_existing_lake_is_fixed_and_no_water_is_added(self):
        height = np.full((17, 17), 20.)
        kind = np.zeros(height.shape, dtype=np.uint8)
        kind[7:10, 7:10] = LAKE
        height[kind == LAKE] = 5.
        grid = self.grid(height, water_kind=kind, water_level=10., runoff=1.)
        flow = StochasticFlow(grid, 1.45e-6, .005)
        for _ in range(4):
            flow.advance(500.)
        result = grid.finish(flow.height)
        np.testing.assert_array_equal(result.water_kind, kind)
        np.testing.assert_array_equal(result.height[kind == LAKE], height[kind == LAKE])

    def test_unstable_diffusion_is_rejected(self):
        grid = self.grid(np.zeros((5, 5)), runoff=1., uplift=.001)
        flow = StochasticFlow(grid, 0., 1.)
        with self.assertRaisesRegex(ValueError, "unstable"):
            flow.advance(2000.)
        np.testing.assert_array_equal(flow.height, grid.base)

    def test_supplied_discharge_crosses_a_lake_and_exits_without_new_water(self):
        height = np.full((7, 7), 20.)
        kind = np.zeros(height.shape, dtype=np.uint8)
        kind[3, 0:2] = RIVER
        kind[3, 2:4] = LAKE
        kind[3, 4] = RIVER
        height[kind != 0] = 0.
        river = np.full(height.shape, -1, dtype=int)
        river[3, 1] = 3 * 7
        river[3, 4] = 3 * 7 + 3
        lake = np.full(height.shape, -1, dtype=int)
        lake[3, 3] = 3 * 7 + 2
        lake[3, 2] = 3 * 7 + 1
        inflow = np.zeros(height.shape)
        inflow[3, 4], inflow[3, 3] = 11., 2.
        grid = self.grid(height, water_kind=kind, water_level=10., river_receivers=river,
                         lake_receivers=lake, inflow=inflow)
        with self.assertRaisesRegex(ValueError,'unbudgeted lake'):
            StochasticFlow(grid, 1.45e-6, .005)
        flow = StochasticFlow(grid, 1.45e-6, .005,allow_unbudgeted_lake_routes=True)
        flow.route()
        np.testing.assert_array_equal(flow.discharge.reshape(height.shape)[3, :5], [13., 13., 13., 13., 11.])
        self.assertEqual(float(flow.discharge[flow.receiver < 0].sum()), 13.)
        flow.advance(500.)
        result = grid.finish(flow.height)
        np.testing.assert_array_equal(result.water_kind, kind)
        np.testing.assert_array_equal(result.lake_receivers, lake)
        np.testing.assert_array_equal(result.height[kind != 0], height[kind != 0])

    def test_land_runoff_is_not_added_as_lake_or_river_discharge(self):
        height=np.full((7,7),20.);kind=np.zeros(height.shape,dtype=np.uint8)
        kind[3,3]=LAKE;kind[3,4]=RIVER;height[kind!=0]=0.
        river=np.full(height.shape,-1,dtype=int);river[3,4]=3*7+3
        inflow=np.zeros(height.shape);inflow[3,4]=500.
        supplied_runoff=np.full(height.shape,2.)
        grid=self.grid(height,water_kind=kind,water_level=10.,river_receivers=river,
                       runoff=supplied_runoff,inflow=inflow)
        self.assertTrue(np.all(grid.rain[kind!=0]==0.))
        self.assertTrue(np.all(supplied_runoff==2.))
        flow=StochasticFlow(grid,0.,0.);flow.route()
        expected=2.*(25-2)*grid.dx**2+500.
        self.assertAlmostEqual(float(flow.discharge[flow.receiver<0].sum()),expected)
        self.assertGreaterEqual(flow.discharge[3*7+4],500.)

    def test_internal_lake_routes_require_a_shared_stable_owner(self):
        height=np.full((5,5),20.);kind=np.zeros((5,5),dtype=np.uint8)
        kind[2,2:4]=LAKE;height[2,2:4]=0.
        receivers=np.full((5,5),-1,dtype=int);receivers[2,3]=2*5+2
        def grid(owner=None):
            return self.grid(height,water_kind=kind,water_level=10.,lake_receivers=receivers,
                             lake_owner=owner,lake_owner_namespace=None if owner is None else 'a'*64)
        with self.assertRaisesRegex(ValueError,'unidentified lake route'):
            StochasticFlow(grid(),0.,0.)
        owners=np.zeros((5,5),dtype=np.uint32);owners[2,2:4]=7
        StochasticFlow(grid(owners),0.,0.).route()
        owners[2,3]=8
        with self.assertRaisesRegex(ValueError,'unbudgeted lake'):
            StochasticFlow(grid(owners),0.,0.)

    def test_rectangular_planar_input_needs_no_game_metadata(self):
        y, x = np.mgrid[:13, :21]
        grid = TeacherGrid(80. + 2*x + y, 64., runoff=1.)
        flow = StochasticFlow(grid, 1.45e-6, .005)
        flow.advance(500.)
        self.assertEqual(flow.height.shape, (13, 21))
        self.assertTrue(np.isfinite(grid.finish(flow.height).height).all())
        self.assertFalse(grid.water.any())
        self.assertAlmostEqual(float(flow.discharge[flow.receiver < 0].sum()), float(grid.rain.sum() * grid.dx**2))

    def test_shifted_planar_windows_hash_the_same_world_positions(self):
        first = TeacherGrid(np.zeros((9, 15)), 4.)
        second = TeacherGrid(np.zeros((9, 15)), 4.)
        first.meta = {"originSouthEastM": [0., 0.]}
        second.meta = {"originSouthEastM": [0., 12.]}
        a = StochasticFlow(first, 0., 0.).choice.reshape(first.base.shape)
        b = StochasticFlow(second, 0., 0.).choice.reshape(second.base.shape)
        np.testing.assert_array_equal(a[:, 3:], b[:, :-3])

    def test_parent_graph_and_inflow_reproduce_parent_discharge_in_window(self):
        rows, cols = 9, 11
        y, x = np.indices((rows, cols))
        height = 500. - 3*x - y
        receivers = np.full(height.shape, -1, dtype=int)
        receivers[:, :-1] = np.arange(rows * cols).reshape(rows, cols)[:, 1:]
        source = 1. + y + x
        parent = accumulate(receivers, source)
        bounds = (2, 7, 3, 9)
        child = partition(receivers, source, bounds)
        grid = TeacherGrid(height[2:7, 3:9], 64., inflow=child.local_source + child.parent_inflow)
        flow = StochasticFlow(grid, 0., 0., flow_receivers=child.receivers)
        flow.route()
        np.testing.assert_array_equal(flow.discharge.reshape(grid.base.shape), parent[2:7, 3:9])
        flow.advance(500.)
        np.testing.assert_array_equal(grid.finish(flow.height).height, grid.base)

    def test_parent_graph_must_match_water_ownership_and_remain_downhill(self):
        height = np.full((5, 5), 5.)
        kind = np.zeros(height.shape, dtype=np.uint8)
        kind[2, 2] = LAKE
        height[2, 2] = 1.
        grid = TeacherGrid(height, 64., water_kind=kind, water_level=2.)
        edges = np.full(height.shape, -1, dtype=int)
        edges[2, 2] = 11
        with self.assertRaisesRegex(ValueError, 'conflict'):
            StochasticFlow(grid, 0., 0., flow_receivers=edges)
        edges[2, 2] = -1
        edges[1, 1] = 7
        flow = StochasticFlow(grid, 0., 0., flow_receivers=edges)
        with self.assertRaisesRegex(ValueError, 'not downhill'):
            flow.route()

    def test_failed_parent_route_does_not_leave_uplift_applied(self):
        y, x = np.mgrid[:5, :5]
        height = 20. - x.astype(float)
        uplift = np.zeros(height.shape)
        uplift[2, 3] = .01
        grid = TeacherGrid(height, 64., uplift=uplift)
        edges = np.full(height.shape, -1, dtype=int)
        edges[2, 2] = 2*5+3
        flow = StochasticFlow(grid, 0., 0., flow_receivers=edges)
        with self.assertRaisesRegex(ValueError, 'not downhill'):
            flow.advance(500.)
        np.testing.assert_array_equal(flow.height, height)

    def test_optional_sediment_conserves_incision_and_preserves_authored_water(self):
        y,x = np.mgrid[:17,:17]
        height = 50. + 2*x + y
        kind = np.zeros(height.shape,dtype=np.uint8)
        kind[8,4] = LAKE
        height[8,4] = 10.
        grid = self.grid(height,water_kind=kind,water_level=12.,runoff=1.)
        flow = StochasticFlow(grid,1.45e-6,.005,sediment=SedimentConfig())
        for _ in range(6): flow.advance(500.)
        result = grid.finish(flow.height)
        np.testing.assert_array_equal(result.water_kind,kind)
        np.testing.assert_array_equal(result.height[kind == LAKE],height[kind == LAKE])
        self.assertGreater(flow.sediment_eroded_m3,0.)
        self.assertAlmostEqual(flow.sediment_eroded_m3,
            flow.sediment_deposited_m3+flow.sediment_exported_m3+flow.sediment_held.sum(),places=6)

    def test_bounded_erosion_with_sediment_preserves_height_and_mass_limits(self):
        y,x=np.mgrid[:17,:17];height=50.+2*x+y
        kind=np.zeros(height.shape,dtype=np.uint8);kind[8,4]=LAKE;height[8,4]=10.
        grid=self.grid(height,water_kind=kind,water_level=12.,runoff=1.,uplift=.0001,max_cut=1.,max_fill=0.)
        flow=StochasticFlow(grid,1.45e-6,.005,sediment=SedimentConfig())
        for _ in range(6):flow.advance(500.)
        result=grid.finish(flow.height)
        self.assertTrue(np.all(result.height[grid.active]>=grid.base[grid.active]-1.-1e-10))
        self.assertTrue(np.all(result.height[grid.active]<=grid.base[grid.active]+1e-10))
        self.assertEqual(grid.max_change_m,1.)
        self.assertAlmostEqual(flow.sediment_eroded_m3,
            flow.sediment_deposited_m3+flow.sediment_exported_m3+flow.sediment_held.sum(),places=6)

    def test_fill_limit_applies_before_routing_and_incision(self):
        y,x=np.mgrid[:9,:9];height=100.+x+y
        a=self.grid(height,runoff=1.,uplift=0.,max_cut=10.,max_fill=0.)
        b=self.grid(height,runoff=1.,uplift=.1,max_cut=10.,max_fill=0.)
        first=StochasticFlow(a,1.45e-6,0.);second=StochasticFlow(b,1.45e-6,0.)
        first.advance(500.);second.advance(500.)
        np.testing.assert_array_equal(first.height,second.height)


if __name__ == "__main__":
    unittest.main()
