"""Tectonic mode (oracle/tectonics.py, the snapshot-driven levels, lateral erosion of gentle rivers). Run:
    python -m unittest discover -s tools/erosion-oracle/tests
"""
import os
import sys
import dataclasses
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oracle import climate, core, lem, levels, sphere, tectonics  # noqa: E402

R = 131072.0


def tile(n=32, N=4096):
    g = sphere.tile_graph(4, N, N // 2 - n // 2, N // 2 - n // 2, n, n, R)
    st = np.zeros((n, n), np.uint8)
    st[[0, -1], :] = 1
    st[:, [0, -1]] = 1
    return g, st.reshape(-1)


def valley(g, n, wall_m, fall):
    """A straight valley along x: its floor falls by `fall` per cell, its walls rise wall_m per cell across."""
    j, i = np.divmod(np.arange(g.n), n)
    return 500.0 - fall * i + wall_m * np.abs(j - n // 2)


class LevelTimeTests(unittest.TestCase):
    def test_child_starts_where_both_end_together(self):
        a, b = levels.level_spec(0).params, levels.level_spec(1).params
        self.assertAlmostEqual(levels.child_start_frac(0), 1.0 - b.dt * b.steps / (a.dt * a.steps))
        self.assertAlmostEqual(levels.child_start_frac(0, 40e6), 1.0 - b.dt * b.steps / 40e6)
        self.assertIsNone(levels.child_start_frac(3))

    def test_snapshot_and_moving_boundary(self):
        g, st = tile(24)
        h0 = 100.0 + core.noise3(g.xyz, 2000.0, 3, 0.5, 5) * 20.0
        lo, hi = np.full(g.n, 100.0), np.full(g.n, 160.0)
        seen = []
        F = lem.Forcing(target=hi, status=st, runoff=np.full(g.n, 0.5), lake_net=np.zeros(g.n), rock=np.zeros(g.n),
                        uplift_rate=lambda t: np.full(g.n, 1e-4), boundary_fn=lambda t: lo + t * (hi - lo),
                        snapshot_t_frac=0.5)
        P = lem.ProcessParams(dt=1e4, steps=20, relax=0.0, log_every=1000)
        s = lem.evolve(g, h0, F, P, callback=lambda step, h, r, Q: seen.append(h[st == 1].mean()), verbose=False)
        self.assertIsNotNone(s.snapshot)
        self.assertAlmostEqual(s.snapshot["t_frac"], 0.5)
        # the rim rises from the boundary's start toward its end, step by step
        self.assertAlmostEqual(seen[0], 100.0, delta=1e-6)
        self.assertTrue(all(b >= a for a, b in zip(seen, seen[1:])))
        self.assertAlmostEqual(seen[-1], 100.0 + 60.0 * (19 / 20), delta=1e-6)
        # uplift so far at the snapshot: half the run's on the free nodes
        free = st == 0
        np.testing.assert_allclose(s.snapshot["uplift_sum"][free], 1e-4 * 1e4 * 10, rtol=1e-9)


class LateralTests(unittest.TestCase):
    def _drop(self, fall, wall_m, s_min, bank_m=np.inf):
        """Height lost by the cells beside the river (the valley's axis), away from the window's ends."""
        n = 32
        g, st = tile(n)
        h = valley(g, n, wall_m, fall)
        r = core.route(g, h, st, np.full(g.n, -1.0, np.float32))
        j, i = np.divmod(np.arange(g.n), n)
        aeff = np.where(j == n // 2, 1e7, 1e3)   # one river, along the axis
        kq = 1e-5 * aeff ** 0.45
        before = h.copy()
        core.lateral(g, r, h, st, kq, aeff, 1e5, 0.5, 1e4, s_min, bank_m)
        bank = (np.abs(j - n // 2) == 1) & (i > 4) & (i < n - 5)
        return (before - h)[bank].mean()

    def test_gentle_river_widens_with_a_least_slope(self):
        gentle = self._drop(0.5, 20.0, 0.0)
        self.assertGreater(self._drop(0.5, 20.0, 0.1), 10.0 * gentle)

    def test_steep_river_unchanged_by_the_least_slope(self):
        self.assertAlmostEqual(self._drop(60.0, 20.0, 0.1), self._drop(60.0, 20.0, 0.0), places=9)

    def test_high_banks_retreat_slower(self):
        low = self._drop(0.5, 10.0, 0.1, 30.0) / 10.0
        high = self._drop(0.5, 120.0, 0.1, 30.0) / 120.0
        self.assertLess(high, 0.5 * low)


class ProvinceTests(unittest.TestCase):
    def test_provinces_are_world_anchored(self):
        """The same positions give the same provinces whatever grid holds them (the hardness's meso octaves
        depend on the grid, nothing else does)."""
        g = sphere.tile_graph(4, 1024, 400, 400, 16, 16, R)
        a = tectonics.provinces(g.xyz, 256.0)
        b = tectonics.provinces(g.xyz[::-1].copy(), 256.0)
        for k in ("belt", "age", "plateau", "basin", "swell", "swell_end", "plateau_start", "dome", "dome_start", "hard"):
            np.testing.assert_allclose(getattr(a, k), getattr(b, k)[::-1], err_msg=k)

    def test_uplift_stops_when_a_swell_ends(self):
        g = sphere.tile_graph(4, 256, 0, 0, 256, 256, R)
        p = tectonics.provinces(g.xyz, 1024.0)
        m = ((p.belt < 1e-9) & (p.plateau < 1e-9) & (p.basin < 0.01) & (p.dome < 1e-9) & (p.ranges < 1e-9)
             & (p.swell > 0.5) & (p.swell_end < 0.6))
        self.assertTrue(m.any())
        early = tectonics.uplift_rate(p, 0.1)[m]
        late = tectonics.uplift_rate(p, 0.95)[m]
        self.assertTrue(np.all(late <= early))
        self.assertLess(late.mean(), 0.5 * early.mean())
        lasting = (6e-5 * (tectonics.CRATON + tectonics.HILLS * p.hills[m]) * np.maximum(1 + 0.4 * p.meso[m], 0)
                   * (1 - p.basin[m]) * (1 - p.plateau[m]))
        np.testing.assert_allclose(late, lasting - 1.5e-5 * p.basin[m], rtol=1e-6, atol=1e-12)

    def test_land_between_belts_keeps_rising(self):
        """Hill country: the land between belts outside basins rises to the end of the run, at a rate that varies
        (hills and small lowlands alternate) rather than stopping and wearing down to one wide plain."""
        g = sphere.tile_graph(4, 256, 0, 0, 256, 256, R)
        p = tectonics.provinces(g.xyz, 1024.0)
        m = (p.belt < 1e-3) & (p.basin < 1e-3) & (p.plateau < 1e-3) & (p.meso > -2.0)
        late = tectonics.uplift_rate(p, 0.99)[m]
        self.assertTrue(np.all(late > 0.0))
        lo, hi = np.percentile(late, [10, 90])
        self.assertGreater(hi / lo, 2.5)

    def test_provinces_keep_their_size_on_a_bigger_planet(self):
        """Every province scale is in metres on the ground: a planet of twice the radius has about the same shares
        of belts, ranges, plateaus, basins and domes, and basins and plateaus stay small enough that their flat floors
        and tops are at most about 15-20 km across on both."""
        from scipy import ndimage
        stats = []
        for radius, n in ((R, 128), (2 * R, 256)):   # the same 1.6 km cells
            p = tectonics.provinces(sphere.planet_xyz(n, radius), 2 * radius / n)
            cell = np.pi / 2 * radius / n / 1000.0
            share = {k: float(np.mean(getattr(p, k) > 0.5)) for k in ("belt", "ranges", "plateau", "basin", "dome")}
            wide = {k: 2 * cell * max(ndimage.distance_transform_edt((getattr(p, k) > 0.5).reshape(6, n, n)[f]).max()
                                      for f in range(6)) for k in ("plateau", "basin")}
            stats.append((share, wide))
        for k in ("belt", "ranges", "plateau", "basin", "dome"):
            a, b = stats[0][0][k], stats[1][0][k]
            self.assertGreater(min(a, b), 0.01, k)
            self.assertLess(abs(a - b) / max(a, b), 0.35, k)
        self.assertLess(stats[0][0]["plateau"], 0.06)
        self.assertLess(stats[0][0]["basin"], 0.08)
        for share, wide in stats:
            for k, km in wide.items():
                self.assertLess(km, 30.0, (k, km))

    def test_late_uplands(self):
        """A plateau's uplift over the rest of the run is the same whenever it starts; a dome rises only after its
        start; both cover a small share of the ground."""
        g = sphere.tile_graph(4, 256, 0, 0, 256, 256, R)
        p = tectonics.provinces(g.xyz, 1024.0)
        self.assertLess((p.plateau > 0.5).mean(), 0.12)
        self.assertLess((p.dome > 0.5).mean(), 0.15)
        n = 9   # plateaus alone, starting from 0.7 to 0.9 of the run
        z, one = np.zeros(n), np.ones(n)
        q = tectonics.Provinces(belt=z, age=z, plateau=one, basin=z, hard=z, strata=one, meso=z, swell=z,
                                swell_end=one, plateau_start=np.linspace(0.7, 0.9, n), dome=z, dome_start=one)
        ts = np.linspace(0.0, 1.0, 4001)
        total = np.mean([tectonics.uplift_rate(q, t) for t in ts], axis=0)
        np.testing.assert_allclose(total, total.mean(), rtol=0.05)
        d = (p.dome > 0.5) & (p.dome_start > 0.6)
        self.assertTrue(d.any())
        flat = dataclasses.replace(p, dome=np.zeros_like(p.dome))
        added = lambda t: (tectonics.uplift_rate(p, t) - tectonics.uplift_rate(flat, t))[d]
        np.testing.assert_allclose(added(0.5), 0.0, atol=1e-15)
        self.assertTrue(np.all(added(0.97) > 0.0))


class ColdAirTests(unittest.TestCase):
    def test_cold_air_is_dry(self):
        """Warm air keeps the game's precipitation; from 10 C it falls about as Earth's does toward the poles."""
        f = climate.cold_air(np.array([25.0, 10.0, -15.0, -50.0]))
        np.testing.assert_allclose(f[:2], 1.0)
        self.assertTrue(0.25 < f[2] < 0.4)
        self.assertTrue(0.04 < f[3] < 0.1)
        wb = climate.water_balance(np.array([-15.0]), np.array([0.7]), precip_scale=f[2:3])
        wb1 = climate.water_balance(np.array([-15.0]), np.array([0.7]))
        np.testing.assert_allclose(wb["P"], wb1["P"] * f[2])

    def test_cold_land_runs_off_less_than_the_tropics(self):
        """The erosion climate: humid polar ground no longer gets more runoff than a humid warm one."""
        r, _ = climate.erosion_runoff(np.array([20.0, -20.0]), np.array([0.6, 0.6]))
        self.assertLess(r[1], r[0] * 1.5)


class GlacierTests(unittest.TestCase):
    def test_season(self):
        frac, excess = tectonics.season(np.array([-20.0, 0.0, 20.0]), amp=10.0)
        np.testing.assert_allclose(frac, [0.0, 0.5, 1.0])
        np.testing.assert_allclose(excess, [0.0, 10.0 / np.pi, 20.0])

    def test_mass_balance_follows_climate(self):
        """Snow is the climate's precipitation: wet cold ground grows more ice than dry; ice grows with height and
        melts away low in a warm climate, but very cold heights are dry; the ice ages are colder than the time
        before them."""
        g = tectonics.GlacierClimate(np.array([-9.0, -9.0, 10.0]), np.array([0.2, 0.8, 0.6]), np.zeros(3))
        low, warm = g(np.zeros(3), 0.95)
        high, _ = g(np.full(3, 3000.0), 0.95)
        pre, _ = g(np.zeros(3), 0.5)
        self.assertGreater(low[1], 3 * low[0])        # wet polar vs dry polar
        self.assertLess(low[2], -1.0)                 # warm lowland: melts
        self.assertTrue(high[0] > low[0] and high[2] > low[2])   # dry polar and temperate: more ice up high
        self.assertLess(high[1], low[1])              # wet polar: its cold heights are drier than its coast
        self.assertTrue(np.all(pre < low))
        self.assertLess(warm[0], 1.0)                 # polar ice in the ice ages: partly frozen to its bed
        self.assertEqual(warm[2], 1.0)


if __name__ == "__main__":
    unittest.main()
