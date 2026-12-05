import unittest

import numpy as np

from convergence import evaluate
from teacher_grid import TeacherGrid


class ConvergenceTests(unittest.TestCase):
    def test_float_metre_spacing_is_valid_for_matched_grids(self):
        y, x = np.mgrid[:17, :17]
        grid = TeacherGrid(20. + x + y, 64.)
        grid.meta = {"id": "fixture", "lat": 0., "lon": 0., "radius": 131072.}
        result = evaluate(grid, grid, grid.base, grid.base, width=512)
        self.assertEqual(result["input"]["maeM"], 0.)
        self.assertEqual(result["surface"]["maeM"], 0.)


if __name__ == "__main__":
    unittest.main()
