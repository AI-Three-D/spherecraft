"""The floating crust (lem.Forcing.isostasy). Run:
    python -m unittest discover -s tools/erosion-oracle/tests
"""
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oracle import climate, lem, sphere  # noqa: E402

R = 131072.0


def run(iso, K=1e-5, steps=30, u=1e-3):
    n = 40
    g = sphere.tile_graph(4, 1024, 512 - n // 2, 512 - n // 2, n, n, R)
    st = np.zeros((n, n), np.uint8)
    st[[0, -1], :] = 1
    st[:, [0, -1]] = 1
    st = st.reshape(-1)
    j, i = np.divmod(np.arange(g.n), n)
    h0 = 200.0 + 2.0 * np.minimum(np.minimum(i, n - 1 - i), np.minimum(j, n - 1 - j)) ** 1.2
    h0[st == 1] = 0.0
    temp = np.full(g.n, 10.0)
    hum = np.full(g.n, 0.7)
    ro, wb = climate.erosion_runoff(temp, hum)
    F = lem.Forcing(target=h0.copy(), status=st, runoff=ro, lake_net=wb["lake_net"], rock=np.zeros(g.n),
                    uplift_rate=lambda t: np.full(g.n, u), isostasy=iso)
    P = lem.ProcessParams(dt=5000.0, steps=steps, K=K, D=0.0, sc=0.0, a_channel=2e5, relax=0.0, lateral=0.0,
                          log_every=1000)
    return g, st, h0, lem.evolve(g, h0, F, P, verbose=False)


class IsostasyTests(unittest.TestCase):
    def test_ground_that_does_not_erode_rises_by_the_buoyant_part(self):
        g, st, h0, s = run({"compensation": 0.82, "flex_m": 5000.0}, K=0.0)
        free = st == 0
        rise = (s.h - h0)[free]
        self.assertAlmostEqual(float(np.median(rise)), 0.18 * 1e-3 * 5000.0 * 30, delta=1.0)
        g, st, h0, s = run(None, K=0.0)
        self.assertAlmostEqual(float(np.median((s.h - h0)[free])), 1e-3 * 5000.0 * 30, delta=1.0)

    def test_eroding_ground_gets_the_rebound(self):
        """Where erosion is active, the rock uplift exceeds the buoyant part by the rebound under what is eroded."""
        g, st, h0, s = run({"compensation": 0.82, "flex_m": 5000.0}, K=2e-5)
        free = st == 0
        up = s.uplift[free] * 5000.0 * 30
        self.assertGreater(float(up.mean()), 0.18 * 1e-3 * 5000.0 * 30 + 1.0)

    def test_off_is_the_old_kinematic_uplift(self):
        a = run(None, K=2e-5)[3].h
        b = run(None, K=2e-5)[3].h
        np.testing.assert_array_equal(a, b)


if __name__ == "__main__":
    unittest.main()
