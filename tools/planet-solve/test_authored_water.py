import unittest
import numpy as np
from exportAuthoredWater import classify


class AuthoredWaterTests(unittest.TestCase):
    def test_only_the_game_sampled_wet_footprint_is_exported(self):
        data = np.zeros((6, 13), dtype=np.float32)
        data[:, 1] = 100.   # authored bed
        data[:, 2] = 110.   # authored lake stage
        data[:, 3] = .5     # inside lake containment
        data[:, 4] = 3.     # lake record present
        data[1, 4] = -1.    # no lake record
        data[2, 3] = 1.1    # outside the footprint
        data[3, 1] = 110.   # dry, at the stage
        data[4, 1] = -51.   # ocean wins over overlapping lake records
        data[5, 1] = -50.   # exact sea level belongs to ocean
        np.testing.assert_array_equal(classify(data, -50.), [1, 0, 0, 0, 2, 2])


if __name__ == '__main__':
    unittest.main()
