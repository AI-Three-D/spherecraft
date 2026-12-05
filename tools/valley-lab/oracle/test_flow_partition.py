import unittest

import numpy as np

from flow_partition import accumulate, partition


class FlowPartitionTests(unittest.TestCase):
    def test_reentry_and_multiple_upstream_edges_preserve_parent_discharge(self):
        shape = (5, 7)
        graph = np.full(shape, -1, dtype=np.int64)
        path = [(2, 0), (2, 1), (1, 2), (0, 3), (1, 4), (2, 4), (2, 5), (3, 5), (3, 4), (3, 3)]
        for a, b in zip(path, path[1:]):
            graph[a] = np.ravel_multi_index(b, shape)
        graph[1, 0] = np.ravel_multi_index((2, 1), shape)
        source = np.arange(1, 36, dtype=float).reshape(shape)
        parent = accumulate(graph, source)
        child = partition(graph, source, (1, 4, 1, 5))
        actual = accumulate(child.receivers, child.local_source + child.parent_inflow)
        np.testing.assert_array_equal(actual, parent[1:4, 1:5])
        self.assertEqual(len(child.incoming_edges), 4)
        self.assertEqual(child.parent_inflow[1, 0], parent[2, 0] + parent[1, 0])
        self.assertEqual(child.parent_inflow[0, 3], parent[0, 3])
        self.assertEqual(child.parent_inflow[2, 3], parent[3, 5])

    def test_partition_agrees_for_multiple_overlapping_regions(self):
        rng = np.random.default_rng(23)
        height = rng.random((11, 17))
        graph = np.full(height.shape, -1, dtype=int)
        for y in range(11):
            for x in range(17):
                candidates = [(yy, xx) for yy in range(max(0, y-1), min(11, y+2))
                              for xx in range(max(0, x-1), min(17, x+2))
                              if height[yy, xx] < height[y, x]]
                if candidates:
                    choice = candidates[int(rng.integers(len(candidates)))]
                    graph[y, x] = np.ravel_multi_index(choice, height.shape)
        source = rng.random(height.shape)
        parent = accumulate(graph, source)
        for bounds in ((0, 11, 0, 17), (1, 9, 2, 13), (2, 10, 6, 16), (4, 5, 7, 8)):
            y0, y1, x0, x1 = bounds
            child = partition(graph, source, bounds)
            actual = accumulate(child.receivers, child.local_source + child.parent_inflow)
            np.testing.assert_allclose(actual, parent[y0:y1, x0:x1], rtol=1e-14, atol=1e-14)

    def test_rejects_cycles_disconnected_edges_and_bad_sources(self):
        graph = np.full((3, 3), -1, dtype=int)
        graph[0, 0], graph[0, 1] = 1, 0
        with self.assertRaisesRegex(ValueError, 'cycle'):
            accumulate(graph, np.ones((3, 3)))
        graph[0, 0], graph[0, 1] = 8, -1
        with self.assertRaisesRegex(ValueError, 'neighbouring'):
            accumulate(graph, np.ones((3, 3)))
        graph[0, 0] = -1
        with self.assertRaisesRegex(ValueError, 'nonnegative'):
            accumulate(graph, np.full((3, 3), -1.))
        with self.assertRaisesRegex(ValueError, 'bounds'):
            partition(graph, np.ones((3, 3)), (0, 4, 0, 3))


if __name__ == '__main__':
    unittest.main()
