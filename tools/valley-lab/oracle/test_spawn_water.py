from types import SimpleNamespace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

import numpy as np

from planet_cascade import YEAR, find_corridor, grade_constrained_path, local_runoff, main_reach
from spawn_water import aggrade_backwaters, capture_minor_courses, merge_spill_feeders, outlet_routes
from forcing import redistribute_rain
from watershed_teacher import (BasinSurface, authored_water_at, couple_trunk_to_receiver, feeders, limit_shore_offset,
                               terrain_coordinates, write_field_ground)


class SharedSpillTests(TestCase):
    def test_grade_limited_river_avoids_a_route_with_a_deep_recovery_cut(self):
        height = np.full((6, 7), 100.)
        height[2, :] = [20., 18., 16., 15., 13., 11., 10.]
        height[3, :] = [20., 19., 11., 18., 13., 12., 10.]
        allowed = np.zeros_like(height, dtype=bool)
        allowed[3, :] = True
        with self.assertRaisesRegex(ValueError, "excavation"):
            grade_constrained_path(height, allowed, (3, 0), (3, 6), 16., 5.)

        allowed[2, 1:-1] = True
        path = grade_constrained_path(height, allowed, (3, 0), (3, 6), 16., 5.)
        points = np.column_stack(np.unravel_index(path, height.shape))
        arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))] * 16.
        stage = np.minimum.accumulate(height.flat[path] - .25 + .00008*arc) - .00008*arc
        self.assertLessEqual(np.max(height.flat[path] - stage), 5.)
        self.assertTrue(np.any(points[:, 0] == 2))

    def test_larger_domain_keeps_the_coarse_branch_when_requested(self):
        def edge(cell, to, enters, leaves, flow):
            return {"cell": cell, "to": to, "kind": 2, "core": None,
                    "enters": enters, "leaves": leaves, "discharge": flow}

        handoff = {"segments": [edge(1, 2, True, True, 35.),
                                edge(3, 4, True, False, 5.8),
                                edge(4, 5, False, True, 6.1)]}
        self.assertEqual([r["cell"] for r in main_reach(handoff)], [1])
        self.assertEqual([r["cell"] for r in main_reach(handoff, anchor=4)], [3, 4])

    def test_grade_route_traverses_a_lake_at_its_held_stage(self):
        height = np.array([[13., 12., 7., 7., 7., 8., 5.]])
        levels = np.full_like(height, np.nan)
        levels[0, 2:5] = 10.
        path, stage = grade_constrained_path(height, np.ones_like(height, dtype=bool), (0, 0), (0, 6),
                                             16., 2.5, water_levels=levels, return_stage=True)

        np.testing.assert_array_equal(path, np.arange(height.size))
        np.testing.assert_allclose(stage[2:5], 10.)
        self.assertTrue(np.all(np.diff(stage) <= 1e-12))

    def test_floor_smoothing_cannot_cut_below_the_grade_or_raise_a_low_bank(self):
        shape = (65, 65)
        zero = np.zeros(shape)
        dry = zero.astype(bool)
        profile = {"path": np.array([[-80., 0.], [0., 0.], [80., 0.]]),
                   "normal": np.tile([0., 1.], (3, 1)), "stage": np.full(3, 52.),
                   "half_water": np.full(3, 7.), "depth": np.full(3, 1.5), "q": np.ones(3),
                   "width": np.full((3, 2), 180.), "bank": np.full((3, 2), 20.),
                   "terrace": np.zeros(3)}
        for natural, expected in [(57., 53.5), (52.2, 52.2)]:
            ground = np.full(shape, natural)
            terrain = SimpleNamespace(dx=16., lake=dry, water=dry, base=ground, floor=zero, level=zero)
            field = BasinSurface(terrain, ground, profile, 1.)
            field.floor_offset = np.full(shape, -8.)
            actual = field.evaluate(np.array([[0., 0.]]), with_bed=False)[0][0]
            self.assertAlmostEqual(actual, expected)

        lake = dry.copy()
        lake[32, 32] = True
        ground = np.full(shape, 62.)
        ground[lake] = 50.
        terrain = SimpleNamespace(dx=16., lake=lake, water=lake, base=ground, floor=zero, level=zero + 52.)
        field = BasinSurface(terrain, ground, profile, 1.)
        heights, levels, wet, *_ = field.evaluate(np.array([[0., 0.], [0., 7.], [0., 8.]]), with_bed=False)
        self.assertEqual(heights[0], 50.)
        np.testing.assert_array_equal(levels, [52., 52., 52.])
        self.assertTrue(np.all(wet & (heights < levels)))
        with TemporaryDirectory() as folder:
            output = Path(folder) / "ground.f32"
            write_field_ground(output, field, 16, 4)
            exported = np.fromfile(output, "<f4").reshape(9, 9, 2)
        np.testing.assert_allclose(exported[4, 6], [heights[-1], levels[-1]])
        self.assertEqual(exported[4, 7, 1], -1e9)

    def test_half_cell_shore_stays_on_the_same_side_in_odd_and_even_halos(self):
        for size in (65, 67):
            harbour = np.zeros((size, size), dtype=bool)
            harbour[size//2, size//2] = True
            terrain = SimpleNamespace(dx=16., base=np.zeros_like(harbour), water=harbour, level=52.*harbour)
            probe = terrain_coordinates(terrain, np.array([[0., 8.]]))
            wet, level = authored_water_at(terrain, probe)
            np.testing.assert_array_equal(wet, [True])
            np.testing.assert_array_equal(level, [52.])

    def test_dry_containment_apron_grades_the_edge_and_holds_the_actual_lake(self):
        dx = 16.
        y, x = (np.indices((65, 65)) - 32.) * dx
        protected = x >= 0.
        water = (x == 112.) & (y == 0.)
        source = np.full(water.shape, 94.)
        terrain = SimpleNamespace(dx=dx, sea=0., lake=water, water=water, base=source,
                                  floor=np.where(protected, 100., 0.), level=np.where(water, 100., 0.))
        profile = {"path": np.array([[-80., -300.], [0., -300.], [80., -300.]]),
                   "normal": np.tile([0., 1.], (3, 1)), "stage": np.full(3, 90.),
                   "half_water": np.full(3, 7.), "depth": np.full(3, 1.5), "q": np.ones(3),
                   "width": np.full((3, 2), 180.), "bank": np.full((3, 2), 20.), "terrace": np.zeros(3)}
        model = BasinSurface(terrain, source, profile, 0., graded_lake_containment=True)
        points = np.column_stack((np.zeros(113), np.arange(-112., 113., 2.)))
        ground, level, wet, *_ = model.evaluate(points, with_bed=False)

        self.assertEqual(ground[0], 94.)
        np.testing.assert_allclose(ground[(points[:, 1] >= 0.) & (points[:, 1] < 96.)], 100.01)
        self.assertLessEqual(np.max(abs(np.diff(ground[:100]))), .481)
        self.assertTrue(wet[-1])
        self.assertEqual(ground[-1], 94.)
        self.assertEqual(level[-1], 100.)

        branch = {"path": np.column_stack((np.zeros(11), np.linspace(-106., -26., 11))),
                  "half_water": np.full(11, 4.), "stage": np.full(11, 93.)}
        with_outlet = BasinSurface(terrain, source, profile, 0., [branch], graded_lake_containment=True)
        heights = with_outlet.evaluate(np.array([[0., -26.], [80., -26.]]), with_bed=False)[0]
        self.assertAlmostEqual(heights[0], 94.)
        self.assertGreater(heights[1], 97.)

    def test_windward_rain_moves_with_wind_and_preserves_epoch_total(self):
        _, x = np.indices((129, 129)) - 64
        height = 1000. * np.exp(-(x / 24.)**2)
        rain = np.ones_like(height)
        east = redistribute_rain(rain, height, 64., 0., .85)
        west = redistribute_rain(rain, height, 64., np.pi, .85)
        self.assertAlmostEqual(east.sum(), rain.sum())
        np.testing.assert_allclose(east, west[:, ::-1])
        self.assertGreater(east[64, 48], east[64, 80])
        np.testing.assert_allclose(redistribute_rain(rain, np.zeros_like(height), 64., 0., .85), rain)

    def test_local_trunk_meets_planet_river_on_its_position_and_grade(self):
        arc = np.linspace(0., 800., 201)
        local = {"path": np.column_stack((arc, .025*arc)), "s": arc, "stage": 105. - .01*arc}
        receiver = {"path": np.column_stack((np.full_like(arc, 810.), arc-400.)),
                    "s": arc, "stage": 104. - .01*arc}
        start = local["path"][0].copy()

        point, grade = couple_trunk_to_receiver(local, receiver, 440.)

        np.testing.assert_array_equal(local["path"][0], start)
        np.testing.assert_array_equal(local["path"][-1], [810., 40.])
        np.testing.assert_array_equal(local["path"][-1], point)
        self.assertEqual(local["stage"][-1], grade)
        self.assertEqual(grade, receiver["stage"][110])
        self.assertLessEqual(np.diff(local["stage"]).max(), 0.)

    def test_two_outlets_share_one_stage_and_add_discharge(self):
        pitch = 16.
        y, x = (np.indices((65, 65)) - 32.) * pitch
        surface = 160. - .045*y + .18*abs(x)
        first = (abs(y + 285) < 50) & (abs(x + 96) < 32)
        second = (abs(y - 24) < 50) & (abs(x - 96) < 32)
        lake = first | second
        rim = np.zeros_like(lake)
        rim[[0, -1], :] = rim[:, [0, -1]] = True
        samples = np.zeros((*lake.shape, 13))
        samples[..., 5] = .8
        samples[..., 6] = .6
        level = np.where(first, 186., np.where(second, 173., -50.))
        ground = np.where(lake, level - 2., surface)
        terrain = SimpleNamespace(dx=pitch, water=lake, lake=lake, ocean=np.zeros_like(lake),
                                  rim=rim, level=level, floor=level, samples=samples)
        path = np.column_stack([np.full(129, 415.), np.linspace(-512, 512, 129)])
        trunk = {"path": path, "stage": 136. - .0002*path[:, 1],
                 "half_water": np.full(len(path), 6.), "s": path[:, 1] + 512.}

        reaches, routes = outlet_routes(terrain, ground, local_runoff(terrain), trunk, "native", wet_season=True)

        self.assertEqual([route["destination"] for route in routes], ["trunk", "reach"])
        through, join = reaches
        k = np.argmin(np.linalg.norm(through["path"] - join["path"][-1], axis=1))
        self.assertAlmostEqual(through["stage"][k], join["stage"][-1], places=8)
        self.assertAlmostEqual(through["q"][-1], through["q"][0] + join["q"][0], places=12)
        self.assertLess(through["q"][-1], .01)
        self.assertTrue(all(np.max(np.diff(reach["stage"])) <= 1e-8 for reach in reaches))

    def test_authored_pools_at_the_same_stage_transfer_flow_once(self):
        pitch, size = 16., 65
        y, x = (np.indices((size, size)) - 32.) * pitch
        first = (abs(y + 240) < 48) & (abs(x) < 64)
        second = (abs(y) < 48) & (abs(x) < 64)
        lake = first | second
        rim = (abs(x) == 512.) | (abs(y) == 512.)
        level = np.where(lake, 156., -50.)
        ground = np.where(lake, level - 2., 150. - .039*y + .12*abs(x))
        samples = np.zeros((*lake.shape, 13))
        samples[..., 4:7] = (1., .8, .6)
        terrain = SimpleNamespace(dx=pitch, lake=lake, water=lake, ocean=np.zeros_like(rim),
                                  rim=rim, level=level, floor=level, samples=samples)
        path = np.column_stack([np.full(129, 415.), np.linspace(-512, 512, 129)])
        trunk = {"path": path, "stage": np.full(len(path), 140.),
                 "half_water": np.full(len(path), 6.), "s": path[:, 1] + 512.}

        reaches, routes = outlet_routes(terrain, ground, local_runoff(terrain), trunk, "native", wet_season=True)
        self.assertEqual([r["destination"] for r in routes], ["lake", "trunk"])
        self.assertEqual(routes[0]["destinationLakeId"], routes[1]["id"])
        np.testing.assert_array_equal(reaches[0]["stage"], 156.)
        self.assertAlmostEqual(routes[1]["upstreamM3s"], routes[0]["overflowM3s"])

        samples[first, 4] = 2.
        _, routes = outlet_routes(terrain, ground, local_runoff(terrain), trunk, "native", wet_season=True)
        self.assertFalse(routes[0]["connected"])
        self.assertEqual(routes[1]["destination"], "trunk")

        parent = {**trunk, "path": path + [-223., 0.], "stage": np.full(len(path), 143.)}
        reaches, routes = outlet_routes(terrain, ground, local_runoff(terrain), trunk, "native",
                                       wet_season=True, parent=parent)
        self.assertEqual(routes[1]["destination"], "parent river")
        self.assertTrue(reaches[0]["receiverParent"])
        self.assertEqual(reaches[0]["stage"][-1], 143.)
        self.assertEqual(reaches[0]["path"][-1, 0], 192.)

        parent["stage"] += 6.
        _, routes = outlet_routes(terrain, ground, local_runoff(terrain), trunk, "native",
                                  wet_season=True, parent=parent)
        self.assertFalse(routes[1]["connected"])
        self.assertGreater(routes[1]["nativeParentGradeConflictM"], 1.8)

    def test_feeder_uses_the_spillway_when_both_follow_the_same_trace(self):
        n, dx = 65, 16.
        terrain = SimpleNamespace(base=np.zeros((n, n)), dx=dx)
        nodes = np.arange(18, 49) * n + 32
        path = np.column_stack(((np.arange(18, 49) - 32) * dx, np.zeros(len(nodes))))
        shared = slice(7, None)
        outlet = {"path": path, "trace": nodes, "q": np.full(len(nodes), .02), "outletId": 7}
        flow = np.linspace(.10, .23, len(nodes[shared]))
        feeder = {"path": path[shared], "trace": nodes[shared], "q": flow}

        reaches, report = merge_spill_feeders(terrain, [feeder], [outlet])

        self.assertEqual(len(reaches), 1)
        self.assertEqual(report[0]["sharedCells"], len(flow))
        self.assertAlmostEqual(outlet["q"][-1], flow[-1])
        self.assertEqual(outlet["q"][0], .02)

    def test_feeder_mouth_keeps_its_own_discharge_before_merging(self):
        n, dx = 65, 16.
        terrain = SimpleNamespace(dx=dx, base=np.full((n, n), 100.),
                                  floor=np.zeros((n, n)), lake=np.zeros((n, n), dtype=bool))
        trunk = np.arange(1, n-1) * n + 32
        arm = np.arange(32*n+1, 32*n+32)
        receiver = np.arange(n*n)
        receiver[arm] = arm + 1
        channel = np.zeros(n*n, dtype=bool)
        channel[arm] = channel[trunk] = True
        discharge = np.zeros(n*n)
        discharge[arm], discharge[trunk] = .18 * YEAR, 4.2 * YEAR
        graph = SimpleNamespace(receiver=receiver, channel=channel, discharge=discharge,
                                edge_length=np.full(n*n, dx))
        axis = np.column_stack(((np.arange(1, n-1)-32) * dx, np.zeros(n-2)))
        stage = {"path": axis, "s": np.arange(n-2) * dx, "stage": np.full(n-2, 99.)}

        branch, = feeders(terrain, terrain.base, graph, trunk, stage, .045)

        np.testing.assert_allclose(branch["q"], .18)
        self.assertAlmostEqual(branch["half_water"][-1], branch["half_water"][0])

    def test_backwater_fill_respects_the_basin_and_original_lake(self):
        n, dx = 65, 16.
        y, x = (np.indices((n, n)) - 32.) * dx
        hole = (abs(x) < 280.) & (abs(y) < 360.)
        lake = ((x + 160)**2 + y**2) < 50**2
        rim = (abs(x) == 512.) | (abs(y) == 512.)
        terrain = SimpleNamespace(dx=dx, water=lake, rim=rim, active=~(lake | rim))
        ground = np.where(hole, 90., 110.)
        path = np.column_stack((np.arange(-260, 265, 5.), np.zeros(105)))
        reach = {"path": path, "stage": np.full(len(path), 98.)}

        full, totals = aggrade_backwaters(terrain, ground, [reach])
        restricted, _ = aggrade_backwaters(terrain, ground, [reach], transport_distance=100.)

        self.assertEqual(totals["basins"], 1)
        self.assertEqual(full[32, 32], 98.85)
        np.testing.assert_array_equal(full[lake | ~hole], ground[lake | ~hole])
        self.assertLess(restricted.sum(), full.sum())

    def test_joined_tributary_can_aggrade_a_low_bank_without_stored_normals(self):
        n, dx = 65, 16.
        y, x = (np.indices((n, n)) - 32.) * dx
        hollow = (abs(y) < 275.) & (16. <= x) & (x <= 80.)
        rim = (abs(x) == 512.) | (abs(y) == 512.)
        ground = np.where(hollow, 96., 100.)
        terrain = SimpleNamespace(dx=dx, water=np.zeros_like(rim), rim=rim, active=~rim)
        path = np.column_stack((np.arange(-235., 236., 5.), np.zeros(95)))
        reach = {"path": path, "stage": np.full(len(path), 98.),
                 "half_water": np.full(len(path), 8.), "join": 710.}

        control, _ = aggrade_backwaters(terrain, ground, [reach])
        filled, report = aggrade_backwaters(terrain, ground, [reach], seed_overbank=True)

        np.testing.assert_array_equal(control, ground)
        np.testing.assert_array_equal(filled[~hollow], ground[~hollow])
        self.assertGreater(report["volumeM3"], 0.)
        self.assertAlmostEqual(filled[32, 34], 98.85)

    def test_capture_records_an_ordinary_receiving_branch(self):
        s = np.linspace(0, 400, 81)
        trunk = {"path": np.column_stack((s, np.full(len(s), 800.))), "s": s,
                 "stage": np.full(len(s), 48.), "half_water": np.full(len(s), 7.)}
        main = {"path": np.column_stack((s, np.zeros_like(s))), "stage": np.full(len(s), 48.),
                "half_water": np.full(len(s), 7.), "q": np.full(len(s), 2.)}
        approach = np.linspace(-200, 200, len(s))
        incoming = {"path": np.column_stack((s, approach)), "stage": np.full(len(s), 48.2),
                    "half_water": np.full(len(s), 5.), "q": np.ones(len(s)), "depth": np.ones(len(s))}

        reports = capture_minor_courses(trunk, [main, incoming])

        self.assertEqual(reports[0]["receiverReachId"], main["reachId"])
        self.assertEqual(incoming["receiverReachId"], main["reachId"])
        self.assertAlmostEqual(incoming["stage"][-1], 48.)
        self.assertEqual(incoming["path"][-1, 1], 0.)

    def test_planet_port_inside_lake_stops_at_the_actual_shore(self):
        n, dx = 65, 16.
        y, x = (np.indices((n, n)) - 32.) * dx
        lake = (x > 310.) & (abs(y) < 63.)
        rim = (abs(x) == 512.) | (abs(y) == 512.)
        height = 105. - .01 * x
        terrain = SimpleNamespace(dx=dx, base=height, lake=lake, level=np.full_like(height, 101.),
                                  ocean=np.zeros_like(lake), rim=rim)
        edges = [{"a": [-512., 0.], "b": [512., 0.], "enters": True, "ocean": False}]

        path = find_corridor(terrain, height, edges, shore_clearance=32.)

        self.assertTrue(lake.flat[path[-1]])
        self.assertFalse(lake.flat[path[:-1]].any())
        self.assertFalse(rim.flat[path[-1]])

    def test_regional_erosion_holds_its_full_relief_away_from_lakes(self):
        distance = np.array([0., 40., 260., 590., 800., 3000.])
        rock_change = np.array([[-1800.], [650.]]) * np.ones_like(distance)

        shore = limit_shore_offset(rock_change, distance)

        np.testing.assert_array_equal(shore[:, 0], [0., 0.])
        np.testing.assert_array_equal(shore[:, 4:], rock_change[:, 4:])
        self.assertTrue(np.all(np.diff(np.abs(shore), axis=1) >= 0))
