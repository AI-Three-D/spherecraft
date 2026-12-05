import unittest

import numpy as np

from process_mesh import projected_jitter_points


class ProjectedJitterTests(unittest.TestCase):
    def test_shifted_windows_share_node_offsets(self):
        size, dx, shift = 129, 64, 64
        y, x = np.indices((size, size))
        points = np.column_stack((x.ravel(), y.ravel())).astype(float)
        fixed = np.zeros((size, size), dtype=bool)
        meta = {"lat": -7.9, "lon": 160.4, "radius": 131072}
        a = projected_jitter_points(points, fixed, size, dx, meta).reshape(size, size, 2)
        b = projected_jitter_points(points, fixed, size, dx,
                                    {**meta, "originSouthEastM": [0, shift * dx]}).reshape(size, size, 2)
        da = a - points.reshape(size, size, 2)
        db = b - points.reshape(size, size, 2)
        np.testing.assert_allclose(da[:, shift:], db[:, :-shift], rtol=0, atol=1e-12)
        self.assertGreater(float(np.max(np.abs(da))), .1)
        self.assertLessEqual(float(np.max(np.abs(da))), .38)

    def test_preserved_sites_do_not_move_and_projection_is_required(self):
        size = 9
        y, x = np.indices((size, size))
        points = np.column_stack((x.ravel(), y.ravel())).astype(float)
        fixed = np.zeros((size, size), dtype=bool)
        fixed[4, 4] = True
        meta = {"lat": 0., "lon": 0., "radius": 131072.}
        moved = projected_jitter_points(points, fixed, size, 64., meta)
        np.testing.assert_array_equal(moved[fixed.ravel()], points[fixed.ravel()])
        with self.assertRaisesRegex(ValueError, "projection metadata"):
            projected_jitter_points(points, fixed, size, 64., {})


if __name__ == "__main__":
    unittest.main()
