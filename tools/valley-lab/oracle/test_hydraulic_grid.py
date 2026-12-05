import unittest
from types import SimpleNamespace

import numpy as np

from hydraulic_grid import HydraulicGrid, discharge_per_width
from run import IrregularFastscape


class HydraulicGridTest(unittest.TestCase):
    def test_variable_uplift_moves_the_exposed_rock_with_the_surface(self):
        n = 17
        y, x = np.indices((n, n))
        rim = (x == 0) | (y == 0) | (x == n-1) | (y == n-1)
        bed = 120. + 2. * y + x
        zero = np.zeros_like(bed)
        wet = zero.astype(bool)
        t = SimpleNamespace(dx=64, base=bed, rim=rim, water=wet, ocean=wet,
                            floor=zero, level=zero, rain=zero, uplift=zero,
                            strata_offset=zero, strata_strength=np.ones_like(bed),
                            erodibility=np.ones_like(bed), critical_slope=None, creep_scale=None)
        solver = IrregularFastscape(t, 2e-6, 0., 7., routing="steepest")
        before = solver.erodibility(np.zeros_like(solver.surface))
        solver.uplift[~solver.fixed] = .001
        solver.advance(40_000, t.rain)
        solver.uplift[~solver.fixed] = .0001
        solver.advance(30_000, t.rain)

        np.testing.assert_allclose(solver.rock_uplift[~solver.fixed], 43.)
        np.testing.assert_allclose(solver.erodibility(np.zeros_like(solver.surface)), before)

    def test_blue_noise_mesh_keeps_authored_water_and_transfers_inflow_once(self):
        n, dx = 33, 64
        y, x = np.indices((n, n))
        rim = (x == 0) | (y == 0) | (x == n-1) | (y == n-1)
        lake = (x - 16)**2 + (y - 16)**2 <= 16
        bed = np.where(lake, 12., 35. + x + 2. * y)
        zero = np.zeros_like(bed)
        rain = np.ones_like(bed)

        def constrain(height):
            height[lake] = bed[lake]

        t = SimpleNamespace(dx=dx, base=bed, water=lake, ocean=zero.astype(bool),
                            level=np.where(lake, 14., 0.), rim=rim, uplift=zero,
                            strata_offset=None, erodibility=rain, floor=zero,
                            critical_slope=None, creep_scale=None, rain=rain, constrain=constrain)
        solver = IrregularFastscape(t, 1.7e-6, .008, 7., mesh_sampling="blue-noise", routing="steepest")
        runoff = rain.copy()
        runoff[6, 7] += 6.
        runoff[24, 11] += 2.
        self.assertAlmostEqual(np.dot(solver.external_rain(runoff), solver.areas), 8 * dx**2)
        self.assertEqual(solver.water.sum(), lake.sum())
        solver.advance(500, runoff)
        height = solver.raster_surface()
        self.assertTrue(np.isfinite(height).all())
        np.testing.assert_array_equal(height[lake], bed[lake])
        np.testing.assert_allclose(height[rim], bed[rim], atol=1e-12, rtol=0)
        self.assertGreater(np.max(np.abs(height[~(lake | rim)] - bed[~(lake | rim)])), .1)

    def test_unit_width_for_sheet_and_channel_flow(self):
        # Sheet runoff halves when the node frontage halves. Concentrated flow
        # carries the same discharge and retains its physical channel width.
        coarse = discharge_per_width(np.array([32_000., 2_000_000.]), 16, 16)
        fine = discharge_per_width(np.array([16_000., 2_000_000.]), 8, 16)
        np.testing.assert_allclose(coarse, fine)

    def test_coincident_steps_have_equal_incision_and_inflow(self):
        def cut(pitch):
            n = 512 // pitch + 1
            samples = np.indices((n, n), dtype=float)
            y, x = samples * pitch
            bed = 20. + .12 * y + .02 * x
            rim = np.zeros_like(bed, dtype=bool)
            rim[[0, -1], :] = rim[:, [0, -1]] = True
            zero = np.zeros_like(bed)
            wet = zero.astype(bool)
            t = SimpleNamespace(dx=pitch, base=bed, water=wet, ocean=wet, level=zero, uplift=zero,
                                strata_offset=None, active=~rim, erodibility=np.ones_like(bed), rim=rim)
            model = HydraulicGrid(t, 16, 1.7e-6, 12, 16, 24)
            inflow = np.zeros_like(bed)
            inflow[-2, n // 2] = 6e6 / pitch**2
            depth = model.incision(bed, np.ones_like(bed), inflow, 2000, 2000, samples.reshape(2, -1))
            return depth.reshape(bed.shape)

        coarse, fine = cut(16), cut(8)
        self.assertGreater(coarse.max(), 0)
        np.testing.assert_allclose(coarse, fine[::2, ::2], rtol=1e-12, atol=1e-12)


if __name__ == "__main__":
    unittest.main()
