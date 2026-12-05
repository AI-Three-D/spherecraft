import unittest
import numpy as np
from climate_water import ClimateWaterConfig, climate_water


class ClimateWaterTests(unittest.TestCase):
    def test_matches_existing_planet_model_and_distinguishes_dry_cold_wet_climates(self):
        out = climate_water([30, 15, -10, 20], [.15, .6, .8, 1.])
        np.testing.assert_allclose(out['runoff'], [.0000896146968, .301582123, 2.002343872, 1.405653809], rtol=2e-6)
        np.testing.assert_allclose(out['lake_net_evaporation'], [2.057539063, .163906128, -2.002343872, -1.0875], atol=3e-7)
        self.assertGreater(out['runoff'][2], out['runoff'][0]*1000)
    def test_rejects_nonfinite_inputs_and_invalid_parameters(self):
        with self.assertRaisesRegex(ValueError, 'finite'):
            climate_water(float('nan'), .5)
        with self.assertRaisesRegex(ValueError, 'invalid'):
            climate_water(10., .5, ClimateWaterConfig(humidity_low=.9, humidity_high=.1))


if __name__ == '__main__': unittest.main()
