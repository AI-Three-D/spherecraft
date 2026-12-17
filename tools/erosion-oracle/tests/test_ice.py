"""Ice as a physical layer (oracle/ice.py and the core's ice routines). Run:
    python -m unittest discover -s tools/erosion-oracle/tests
"""
import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oracle import core, ice, sphere  # noqa: E402

YEAR = 31556952.0
RG = 910.0 * 9.81


def flat(nx, dx, R=1e8):
    """A nearly flat nx x nx tile of cell size dx, with planar coordinates about its centre."""
    N = int(round(2 * R / dx))
    i0 = N // 2 - nx // 2
    g = sphere.tile_graph(4, N, i0, i0, nx, nx, R, jitter=0.0)
    xy = np.stack([g.xyz[:, 0] - g.xyz[:, 0].mean(), g.xyz[:, 1] - g.xyz[:, 1].mean()], 1)
    return g, xy


def border(g, nx):
    f = np.zeros((nx, nx), np.uint8)
    f[[0, -1], :] = 1
    f[:, [0, -1]] = 1
    return f.reshape(-1)


class ShallowIceTests(unittest.TestCase):
    def test_halfar_dome(self):
        """core.ice_step against Halfar's (1983) similarity solution for a dome spreading on a flat bed."""
        g, xy = flat(141, 1000.0)
        r = np.hypot(xy[:, 0], xy[:, 1])
        A = 1e-16
        gam = 0.4 * A * RG ** 3
        H0, R0 = 1500.0, 25000.0
        a, b = 1 / 9, 1 / 18
        t0 = (b / gam) * (7 / 4) ** 3 * R0 ** 4 / H0 ** 7

        def exact(t):
            f = t0 / t
            return H0 * f ** a * np.maximum(1 - (f ** b * r / R0) ** (4 / 3), 0) ** (3 / 7)

        H = exact(t0)
        V0 = float((H * g.area).sum())
        fixed = border(g, 141)
        zero = np.zeros(g.n)
        t = t0
        for _ in range(20):
            s = ice.core.ice_step(g, zero, H, zero, np.full(g.n, 0.4 * A / YEAR), zero, fixed, None, 500.0,
                                  picard=6, picard_tol=0.05)
            H = s.H
            t += 500.0
        He = exact(t)
        c = int(np.argmin(r))
        self.assertLess(abs(H[c] / He[c] - 1), 0.03)
        self.assertLess(abs(float((H * g.area).sum()) / V0 - 1), 1e-3)
        self.assertLess(abs(r[H > 1].max() - r[He > 1].max()), 1500.0)


class PlasticTests(unittest.TestCase):
    def test_nye_profile_on_a_flat_bed(self):
        """A plastic ice strip on a flat bed: H = sqrt(2 tau x / (rho g)) at distance x from the margin."""
        nx = 121
        dx = 1000.0
        g, xy = flat(nx, dx)
        j, i = np.divmod(np.arange(g.n), nx)
        ext = (np.abs(j - nx // 2) <= 40).astype(np.uint8)      # a band 81 cells wide, margins along rows
        tau = np.full(g.n, 1e5)
        s = core.ice_plastic(g, np.zeros(g.n), tau, ext, np.zeros(g.n, np.uint8))
        x = (41 - np.abs(j - nx // 2)) * dx                   # distance from the margin seed row
        sel = (ext == 1) & (np.abs(i - nx // 2) < 20)
        nye = np.sqrt(2 * 1e5 * x[sel] / RG)
        err = np.abs(s[sel] / nye - 1)
        self.assertLess(float(err.max()), 0.03)
        self.assertTrue(np.all(s[ext == 0] == 0.0))

    def test_low_yield_stress_gives_a_thinner_lobe(self):
        g, xy = flat(61, 1000.0)
        r = np.hypot(xy[:, 0], xy[:, 1])
        ext = (r < 25000).astype(np.uint8)
        hi = core.ice_plastic(g, np.zeros(g.n), np.full(g.n, 1.5e5), ext, np.zeros(g.n, np.uint8))
        lo = core.ice_plastic(g, np.zeros(g.n), np.full(g.n, 2.5e4), ext, np.zeros(g.n, np.uint8))
        c = int(np.argmin(r))
        self.assertAlmostEqual(lo[c] / hi[c], math.sqrt(2.5e4 / 1.5e5), delta=0.02)


class BalanceTests(unittest.TestCase):
    def test_balance_flux_closes(self):
        """What the accumulation adds is either melted on the way, or left at sinks of the ice surface."""
        nx = 41
        g, xy = flat(nx, 1000.0)
        r = np.hypot(xy[:, 0], xy[:, 1])
        rng = np.random.default_rng(3)
        s = 2000.0 - 0.05 * r + 5.0 * rng.random(g.n)
        smb = np.where(r < 10000, 1.0, -2.0)
        src = np.maximum(smb, 0) * g.area
        loss = np.maximum(-smb, 0) * g.area
        i_in, out, qslot, order = core.ice_balance(g, s, np.arange(g.n), src, loss)
        consumed = np.minimum(i_in + src, loss)
        lower = np.array([np.any(s[g.nbr[g.off[k]:g.off[k + 1]]] < s[k]) for k in range(g.n)])
        kept = out[~lower].sum()
        self.assertAlmostEqual(float(consumed.sum() + kept) / float(src.sum()), 1.0, places=5)
        self.assertTrue(np.all(out <= i_in + src + 1e-6))

    def test_debris_is_conserved(self):
        nx = 41
        g, xy = flat(nx, 1000.0)
        r = np.hypot(xy[:, 0], xy[:, 1])
        s = 2000.0 - 0.05 * r
        smb = np.where(r < 8000, 1.0, -1.0)
        src = np.maximum(smb, 0) * g.area
        loss = np.maximum(-smb, 0) * g.area
        i_in, out, qslot, order = core.ice_balance(g, s, np.arange(g.n), src, loss)
        rock = np.where(r < 6000, 3.0, 0.0)
        fixed = border(g, nx)
        dep, lost = core.ice_debris(g, s, qslot, src, fixed, rock, order, inflow=i_in)
        self.assertAlmostEqual(float(dep.sum() + lost), float(rock.sum()), places=6)
        # it melts out where the ice ends, not where it was picked up
        self.assertLess(float(dep[r < 6000].sum()), 0.05 * float(rock.sum()))


def mountain(nx, N, R, height=3200.0):
    i0 = N // 2 - nx // 2
    g = sphere.tile_graph(4, N, i0, i0, nx, nx, R, jitter=0.0)
    u = g.xyz / np.linalg.norm(g.xyz, axis=1)[:, None]
    r = R * np.arccos(np.clip(u @ u[g.n // 2], -1.0, 1.0))      # distance along the sphere from the centre
    rng = np.random.default_rng(7)
    b = height * np.exp(-(r / (0.3 * r.max())) ** 2) + 20.0 * rng.random(g.n)
    return g, b


def model(g, b, nx, dT=-6.0):
    temp = 8.0 - 0.0065 * b           # the game's climate at its ground: 8 C at sea level
    # the same seasons at every latitude, so that tiles of different angular size see the same climate
    P = ice.IceParams(season_equator=12.0, season_pole=12.0)
    return ice.IceModel(g, temp, np.full(g.n, 0.7), b, border(g, nx), np.zeros(g.n, bool), params=P,
                        climate_fn=lambda gf: dT, continentality=np.full(g.n, 0.5))


class IceModelTests(unittest.TestCase):
    def test_a_cold_mountain_grows_an_ice_cap_and_a_warm_one_does_not(self):
        nx = 61
        g, b = mountain(nx, 256, 131072.0)
        cold = model(g, b, nx, dT=-6.0)
        for k in range(4):
            out = cold.advance(b, k / 4, (k + 1) / 4, 20000.0)
        self.assertGreater(float(out.H.max()), 100.0)
        self.assertGreater(float(out.cover[b > 2500].mean()), 0.9)
        # the ice ends on land: tongues reach below the snowline, but not to the edge of the tile
        self.assertEqual(float(out.H.reshape(nx, nx)[[1, -2], :].max()), 0.0)
        self.assertEqual(float(out.H.reshape(nx, nx)[:, [1, -2]].max()), 0.0)
        self.assertGreater(float(out.melt.sum()), 0.0)
        self.assertGreater(float(out.erosion.max()), 0.0)
        self.assertTrue(np.all(out.erosion >= 0.0))
        warm = model(g, b, nx, dT=+12.0)
        out = warm.advance(b, 0.0, 0.25, 20000.0)
        self.assertEqual(float(out.H.max()), 0.0)
        self.assertEqual(float(out.erosion.max()), 0.0)

    def test_radius_agnostic(self):
        """The same ground at the same cell size on a planet twice as big gives the same ice (to the difference of
        the two grids: tiles far smaller than the planet, so that the projection bends them alike)."""
        nx = 61
        res = []
        for N, R in ((1024, 524288.0), (2048, 1048576.0)):
            g, b = mountain(nx, N, R)
            m = model(g, b, nx)
            for k in range(3):
                out = m.advance(b, k / 3, (k + 1) / 3, 20000.0)
            res.append(out)
        a, c = res
        va = float(a.H.sum())
        vc = float(c.H.sum())
        self.assertGreater(va, 0.0)
        self.assertLess(abs(vc / va - 1), 0.06)
        self.assertLess(abs(float(c.erosion.sum()) / float(a.erosion.sum()) - 1), 0.06)
        self.assertLess(abs(float(c.warm[c.cover > 0].mean()) - float(a.warm[a.cover > 0].mean())), 0.05)

    def test_supercooling_limits_basin_depth(self):
        """Ice digging a basin: the bed may not go below lip - ratio x (ice surface fall to the lip)."""
        nx = 61
        g, xy = flat(nx, 1000.0)
        j, i = np.divmod(np.arange(g.n), nx)
        b = np.full(g.n, 500.0) - 2.0 * i                    # a gentle bed falling to +i
        s = 1500.0 - 8.0 * i                                 # the ice surface falls 8 m per cell
        E = np.where((np.abs(i - 30) <= 3) & (np.abs(j - 30) <= 3), 600.0, 0.0)
        m = model(g, b, nx)
        El = m.supercool_limit(b, E, s)
        b1 = b - El
        hf, parent = core.flood(g, b1, m.fixed)
        lake = hf > b1 + 1e-6
        self.assertTrue(lake.any())
        # the deepest point of the basin is bounded by the ice-surface fall to its lip
        k = int(np.argmin(np.where(lake, b1, np.inf)))
        depth = hf[k] - b1[k]
        fall_max = 8.0 * (36 - i[k])                         # the lip lies on the basin's downstream side
        self.assertLessEqual(depth, m.P.supercool_ratio * fall_max + 1e-6)
        self.assertLess(depth, 600.0)
        self.assertGreater(depth, 10.0)
        self.assertTrue(np.all(El <= E))


    def test_ice_below_sea_level_erodes_only_while_grounded(self):
        nx = 61
        g, b = mountain(nx, 256, 131072.0)
        m = model(g, b, nx)
        for k in range(2):
            free = m.advance(b, k / 2, (k + 1) / 2, 20000.0)
        sea = 1500.0
        m = model(g, b, nx)
        m.sea_level = sea
        for k in range(2):
            out = m.advance(b, k / 2, (k + 1) / 2, 20000.0)
        dug = out.erosion > 0
        hmax = max(float(out.H.max()), float(free.H.max()))
        self.assertTrue(np.all((b - out.erosion)[dug] >= sea - (910.0 / 1028.0) * hmax - 1e-6))
        deep = b < sea - (910.0 / 1028.0) * max(float(out.H.max()), float(free.H.max()))
        self.assertTrue(deep.any())
        self.assertEqual(float(out.erosion[deep].max()), 0.0)
        self.assertGreater(float(free.erosion[deep].max()), 0.0)


class PDDTests(unittest.TestCase):
    def test_degree_days_of_a_warm_and_a_cold_year(self):
        t = ice.PDDTable(4.5, 0.0, 3.0)
        pdd, snow = t(np.array([20.0, -30.0, 0.0]), np.array([0.0, 0.0, 10.0]))
        self.assertAlmostEqual(pdd[0], 20.0 * 365.2425, delta=5.0)      # always above freezing
        self.assertLess(pdd[1], 1e-3)
        self.assertEqual(snow[1], 1.0)
        self.assertGreater(pdd[2], 0.0)
        self.assertGreater(snow[2], 0.3)
        self.assertLess(snow[2], 0.7)


if __name__ == "__main__":
    unittest.main()
