import unittest

import numpy as np

from fixed_reach import FixedReach, FixedReachLayout


class FixedReachTests(unittest.TestCase):
    def test_overlapping_requests_agree_with_independent_caches(self):
        layout = FixedReachLayout(tile_cells=32, halo_cells=16, blend_cells=6)
        calls = []

        def solve(y, x):
            calls.append((y, x))
            yy, xx = np.indices((layout.samples_per_side,) * 2)
            yy += y * layout.tile_cells - layout.halo_cells
            xx += x * layout.tile_cells - layout.halo_cells
            return np.sin(yy / 9.) + np.cos(xx / 11.) + .3 * y - .2 * x

        first, second = FixedReach(layout, solve), FixedReach(layout, solve)
        ay, ax = np.mgrid[-28:30, -35:35]
        by, bx = np.mgrid[-10:45, -10:55]
        a, b = first.evaluate(ay, ax), second.evaluate(by, bx)
        np.testing.assert_array_equal(a[18:, 25:], b[:40, :45])
        before = len(calls)
        np.testing.assert_array_equal(first.evaluate(ay, ax), a)
        self.assertEqual(len(calls), before)

    def test_blend_preserves_constants_and_smooths_tile_boundaries(self):
        layout = FixedReachLayout(tile_cells=32, halo_cells=16, blend_cells=6)
        constant = FixedReach(layout, lambda y, x: np.full((layout.samples_per_side,) * 2, 12.5))
        y, x = np.mgrid[-20:21, -40:41]
        np.testing.assert_allclose(constant.evaluate(y, x), 12.5, rtol=0, atol=1e-14)
        stepped = FixedReach(layout, lambda y, x: np.full((layout.samples_per_side,) * 2, x, dtype=float))
        values = stepped.evaluate(np.zeros(7), np.arange(-3, 4))
        self.assertTrue(np.all(np.diff(values) >= 0))
        self.assertLess(float(np.max(np.diff(values))), .2)

    def test_invalid_layout_query_and_solver_output_fail(self):
        with self.assertRaises(ValueError):
            FixedReachLayout(tile_cells=10, halo_cells=2, blend_cells=2)
        layout = FixedReachLayout(tile_cells=32, halo_cells=16, blend_cells=6)
        field = FixedReach(layout, lambda y, x: np.zeros((3, 3)))
        with self.assertRaisesRegex(ValueError, "integer lattice"):
            field.evaluate(1.5, 2)
        with self.assertRaisesRegex(ValueError, "invalid tile"):
            field.evaluate(0, 0)


if __name__ == "__main__":
    unittest.main()
