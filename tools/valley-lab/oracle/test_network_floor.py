"""Regression checks for reservoir connectivity and authored lake protection."""
import unittest
from types import SimpleNamespace

import numpy as np

from network_floor import downstream_order, route_network, shape_network


class ReservoirTest(unittest.TestCase):
    def test_prescribed_route_checks_cycles_and_orders_recipients_first(self):
        receivers = np.array([2, 0, 3, 3], dtype=np.int32)
        np.testing.assert_array_equal(downstream_order(receivers), [3, 2, 0, 1])
        with self.assertRaisesRegex(ValueError, "cycle"):
            downstream_order(np.array([1, 0], dtype=np.int32))

    def landscape(self, closed=False):
        n = 65
        y, x = np.indices((n, n))
        rim = (y == 0) | (x == 0) | (y == n - 1) | (x == n - 1)
        terrain_height = (.19 * (n - 4 - y) + .028 * (x - 32)**2)
        lake = (y >= 28) & (y <= 34) & (abs(x - 32) <= 3)
        prior = terrain_height.copy()
        level = 3. if closed else 5.6
        prior[lake] = level - .8
        ocean = terrain_height <= 0
        reservoir_pad = (y >= 34) & (y <= 39) & (abs(x - 32) < 3)
        if closed:
            prior[reservoir_pad & ~lake] = 7.
        else:
            prior[reservoir_pad & ~lake] = level + .01
        floor = np.where(reservoir_pad & ~lake, level, 0.)
        samples = np.zeros((n, n, 13))
        samples[:, :, 4] = np.where(lake, 1, -1)
        fixed = ocean | lake
        lake_levels = np.where(lake, level, 0.)

        def constrain(height):
            height[~rim & ~fixed] = np.maximum(floor[~rim & ~fixed] + .01, height[~rim & ~fixed])
            height[fixed] = prior[fixed]

        terrain = SimpleNamespace(
            dx=16., sea=0., base=prior, level=lake_levels, lake=lake, rim=rim, water=fixed,
            ocean=ocean, floor=floor, samples=samples, constrain=constrain,
            relief=np.ones((n, n)), erodibility=np.ones((n, n)),
            lake_footprint_changes=lambda h: int(np.count_nonzero(h[reservoir_pad & ~lake] < level)),
        )
        return terrain, prior

    def test_overflow_connects_to_sea_and_preserves_lake_bed(self):
        terrain, bed = self.landscape()
        graph = route_network(terrain, bed, np.ones_like(bed), 20_000.)
        after, stage, wet, report = shape_network(terrain, bed, graph, 1., meander=0.)
        self.assertEqual(report["lakeSpillEdges"], 1)
        self.assertEqual(report["wetLakeSpills"], [1, 1])
        self.assertGreater(report["wetSeaMouths"][0], 0)
        self.assertEqual(report["uphillEdges"], 0)
        self.assertEqual(report["wetHeightChangeM"], 0)
        self.assertEqual(report["authoredLakeFootprintChanges"], 0)
        self.assertTrue(np.all(stage[wet & ~terrain.water] > after[wet & ~terrain.water]))
        np.testing.assert_array_equal(stage[terrain.water], terrain.level[terrain.water])

    def test_closed_reservoir_does_not_gain_a_spillway(self):
        terrain, bed = self.landscape(closed=True)
        graph = route_network(terrain, bed, np.ones_like(bed), 20_000.)
        self.assertEqual(graph.measures["lakeTerminals"], 1)
        self.assertEqual(graph.measures["interiorLandTerminals"], 0)
        self.assertFalse(graph.spills.any())


if __name__ == "__main__":
    unittest.main()
