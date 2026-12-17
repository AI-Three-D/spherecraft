"""The simulation-hydrology lab (oracle/labrec.py, oracle/hydrometrics.py). Run:
    python -m unittest discover -s tools/erosion-oracle/tests
"""
import os
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oracle import climate, hydrometrics, labrec, lem, sphere, tectonics  # noqa: E402

R = 131072.0


def tile(n=32, N=4096):
    g = sphere.tile_graph(4, N, N // 2 - n // 2, N // 2 - n // 2, n, n, R)
    st = np.zeros((n, n), np.uint8)
    st[[0, -1], :] = 1
    st[:, [0, -1]] = 1
    return g, st.reshape(-1)


def run(g, st, h0, recorder=None, glacier=True):
    n = g.n
    temp = np.full(n, -4.0)
    hum = np.full(n, 0.6)
    ro, wb = climate.erosion_runoff(temp, hum)
    prov = tectonics.provinces(g.xyz, 64.0)
    F = lem.Forcing(target=h0.copy(), status=st, runoff=ro, lake_net=wb["lake_net"], rock=np.zeros(n),
                    uplift_rate=lambda t: np.full(n, 1e-3),
                    rock_params=tectonics.Rock(prov, g.xyz, 64.0, 1e-5, 0.8, 0.02, 1.0, tectonics.LATERAL),
                    glacier_fn=tectonics.GlacierClimate(temp, hum, h0, 0.9) if glacier else None)
    P = lem.ProcessParams(dt=2000.0, steps=12, D=0.02, sc=0.8, a_channel=2e4, relax=0.0, lateral=0.5, log_every=100)
    return lem.evolve(g, h0, F, P, verbose=False, recorder=recorder)


class RecorderTests(unittest.TestCase):
    def test_recorder_does_not_change_the_run(self):
        n = 32
        g, st = tile(n)
        j, i = np.divmod(np.arange(g.n), n)
        h0 = 900.0 + 25.0 * np.abs(j - n // 2) - 8.0 * i + 3.0 * np.sin(0.7 * i) * np.cos(0.9 * j)
        a = run(g, st, h0)
        rec = labrec.Recorder(g, 0.9, history_years=20e6, every=4)
        b = run(g, st, h0, recorder=rec)
        np.testing.assert_array_equal(a.h, b.h)
        self.assertEqual(len(rec.series), 12)
        with tempfile.TemporaryDirectory() as d:
            rec.save(d)
            t, ice, lake, warm = labrec.load_frames(d)
            self.assertEqual(ice.shape, (4, g.n))      # steps 0, 4, 8 and the last
            self.assertTrue(os.path.exists(os.path.join(d, "lab_h_prefill.npy")))
            self.assertAlmostEqual(float(t[-1]), 20.0 * (0.9 + 0.1 * 1.0), places=4)

    def test_erosion_by_process_adds_up(self):
        n = 32
        g, st = tile(n)
        j, i = np.divmod(np.arange(g.n), n)
        h0 = 900.0 + 25.0 * np.abs(j - n // 2) - 8.0 * i
        rec = labrec.Recorder(g, 0.0, every=100)
        run(g, st, h0, recorder=rec, glacier=False)
        self.assertEqual(float(np.abs(rec.ero["glacial"]).max()), 0.0)
        self.assertGreater(float(rec.ero["fluvial"].sum()), 0.0)


class MetricTests(unittest.TestCase):
    def test_power_law_exponent_is_recovered(self):
        rng = np.random.default_rng(1)
        tau = 2.14
        a = 0.46 * (1 - rng.random(4000)) ** (-1.0 / (tau - 1.0))
        est, err, n = hydrometrics.powerlaw_tau(a)
        self.assertEqual(n, 4000)
        self.assertLess(abs(est - tau), 3 * err)

    def test_accumulation_follows_the_tree(self):
        # 0 -> 1 -> 2 <- 3, 4 -> 3 ; 2 is the outlet
        rcv = np.array([1, 2, -1, 2, 3])
        acc = hydrometrics._accumulate_fast(rcv, np.ones(5))
        np.testing.assert_array_equal(acc, [1, 2, 5, 2, 1])


if __name__ == "__main__":
    unittest.main()
