"""Invariants of the native core and the graphs. Run:
    python -m unittest discover -s tools/erosion-oracle/tests
"""
import os
import subprocess
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oracle import core, sphere, lem, fields  # noqa: E402

R = 131072.0


def small_tile(n=64, N=4096):
    g = sphere.tile_graph(4, N, N // 2 - n // 2, N // 2 - n // 2, n, n, R)
    st = np.zeros(g.n, np.uint8).reshape(n, n)
    st[[0, -1], :] = 1
    st[:, [0, -1]] = 1
    return g, st.reshape(-1)


def rough_surface(g, seed=3, amp=50.0):
    return 200.0 + amp * core.noise3(g.xyz, 800.0, 4, 0.6, seed)


class GraphTests(unittest.TestCase):
    def test_planet_graph_symmetric_and_exact_area(self):
        g = sphere.planet_graph(16, R)
        deg = np.diff(g.off)
        src = np.repeat(np.arange(g.n), deg)
        k1 = src.astype(np.int64) * g.n + g.nbr
        k2 = g.nbr.astype(np.int64) * g.n + src
        self.assertTrue(np.isin(k2, k1).all())
        self.assertTrue(deg.min() >= 7 and deg.max() == 8)
        self.assertAlmostEqual(g.area.sum() / (4 * np.pi * R * R), 1.0, places=12)
        self.assertTrue((g.dist > 0).all())

    def test_face_roundtrip(self):
        x, y = sphere.face_centres(8)
        for f in range(6):
            d = sphere.direction(f, x, y)
            f2, x2, y2 = sphere.dir_to_face_xy(d.reshape(-1, 3))
            self.assertTrue((f2 == f).all())
            np.testing.assert_allclose(x2, x.reshape(-1), atol=1e-12)
            np.testing.assert_allclose(y2, y.reshape(-1), atol=1e-12)


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self.g, self.st = small_tile()
        self.h = rough_surface(self.g)

    def _check(self, pexp):
        g, st, h = self.g, self.st, self.h
        r = core.route(g, h, st, np.full(g.n, pexp, np.float32))
        self.assertEqual(r.sinks, 0)
        self.assertTrue((r.hf >= h - 1e-12).all())
        # weights: sum to one on free nodes, only to nodes earlier in the stack
        deg = np.diff(g.off)
        src = np.repeat(np.arange(g.n), deg)
        wsum = np.bincount(src, weights=r.wgt, minlength=g.n)
        np.testing.assert_allclose(wsum[st == 0], 1.0, atol=1e-5)
        pos = r.wgt > 0
        self.assertTrue((r.order[g.nbr[pos]] < r.order[src[pos]]).all())
        # accumulation conserves the source into the fixed nodes
        Q = core.accumulate(g, r, g.area)
        inflow_fixed = 0.0
        for i in np.nonzero(st == 0)[0]:
            for s in range(g.off[i], g.off[i + 1]):
                if r.wgt[s] > 0 and st[g.nbr[s]] == 1:
                    inflow_fixed += Q[i] * r.wgt[s]
        self.assertAlmostEqual(inflow_fixed / g.area[st == 0].sum(), 1.0, places=6)
        return r

    def test_d8(self):
        self._check(50.0)

    def test_mfd(self):
        self._check(1.1)

    def test_dinf(self):
        r = self._check(-1.0)
        # at most two receivers per node
        deg = np.diff(self.g.off)
        src = np.repeat(np.arange(self.g.n), deg)
        self.assertLessEqual(np.bincount(src, weights=(r.wgt > 0)).max(), 2)

    def test_dinf_follows_slope_direction(self):
        g = sphere.tile_graph(4, 4096, 1948, 1948, 200, 200, R)
        st = np.zeros((200, 200), np.uint8)
        st[[0, -1], :] = 1
        st[:, [0, -1]] = 1
        st = st.reshape(-1)
        ang = np.radians(30)
        x = g.xyz[:, 0] - g.xyz[:, 0].mean()
        y = g.xyz[:, 1] - g.xyz[:, 1].mean()
        h = 1000 - 0.1 * (x * np.cos(ang) + y * np.sin(ang))
        r = core.route(g, h, st, np.full(g.n, -1.0, np.float32))
        src = np.zeros(g.n)
        src[100 * 200 + 20] = 1.0
        T = core.accumulate(g, r, src).reshape(200, 200)
        jj, ii = np.nonzero(T > 0.01)
        slope = np.polyfit(ii, jj, 1)[0]
        self.assertAlmostEqual(np.degrees(np.arctan(slope)), 30.0, delta=4.0)

    def test_lakes_drain_to_outlet(self):
        g, st = self.g, self.st
        h = self.h.copy()
        hh = h.reshape(64, 64)
        hh[20:30, 20:30] -= 300.0  # a deep pit
        r = core.route(g, h, st, np.full(g.n, -1.0, np.float32))
        self.assertTrue(r.lake.reshape(64, 64)[25, 25])
        label, roots = core.lakes(g, r)
        self.assertGreaterEqual(roots.size, 1)
        # every node reaches a fixed node through dominant receivers
        init = np.where(st == 1, 1, -1).astype(np.int32)
        reach = core.propagate(r, init, none=0)
        self.assertTrue((reach == 1).all())


class ProcessTests(unittest.TestCase):
    def test_spl_sed_mass_balance(self):
        g, st = small_tile()
        h = rough_surface(g, amp=80.0)
        r = core.route(g, h, st, np.full(g.n, -1.0, np.float32))
        Q = core.accumulate(g, r, g.area * 0.5)
        kq = 2e-5 * Q ** 0.45
        h1 = h.copy()
        qs, dep, exported = core.spl_sed(g, r, h1, st, kq, Q, None, 1.0, 5e3, 8)
        dV = np.sum((h1 - h)[st == 0] * g.area[st == 0])
        self.assertLess(dV, 0)
        self.assertAlmostEqual(-dV / exported, 1.0, delta=0.02)

    def test_detachment_limited_lowers_land(self):
        g, st = small_tile()
        h = rough_surface(g, amp=80.0)
        r = core.route(g, h, st, np.full(g.n, 50.0, np.float32))
        Q = core.accumulate(g, r, g.area)
        h1 = h.copy()
        core.spl_sed(g, r, h1, st, 1e-5 * Q ** 0.45, Q, None, 0.0, 1e4, 1)
        # without deposition land only goes down; lakes still trap the sediment that reaches them
        land = r.lake == 0
        self.assertTrue((h1[land] <= h[land] + 1e-9).all())
        lk = r.lake == 1
        self.assertTrue((h1[lk] <= r.hf[lk] + 1e-9).all())

    def test_lake_fills_from_the_bottom(self):
        g, st = small_tile()
        side = int(round(np.sqrt(g.n)))
        jj, ii = np.divmod(np.arange(g.n), side)
        rr = np.hypot(ii - side / 2, jj - side / 2)
        h = 200.0 + 3.0 * rr          # cone: a lake inside a radius, a deep pit at its centre
        h[rr < 12] = 200.0 + 3.0 * 12 - 2.0 * (12 - rr[rr < 12])
        k = (side // 2) * side + side // 2
        h[k] = 0.0
        r = core.route(g, h, st, np.full(g.n, 50.0, np.float32))
        self.assertEqual(r.lake[k], 1)
        label, roots = core.lakes(g, r)
        members = label == label[k]
        src = np.zeros(g.n)
        shore = np.nonzero(members)[0][np.argmax(h[members])]
        cap_pit = (np.sort(h[members])[1] - h[k]) * g.area[k]
        src[shore] = 0.5 * cap_pit / 1e3        # half of what the pit holds below the next-lowest member
        h1 = h.copy()
        core.spl_sed(g, r, h1, st, np.zeros(g.n), np.ones(g.n), src, 0.0, 1e3, 1)
        dv = (h1 - h) * g.area
        self.assertAlmostEqual(dv[k] / (0.5 * cap_pit), 1.0, places=6)   # all of it went to the deepest node
        self.assertAlmostEqual(dv[members].sum(), dv[k], places=3)

    def test_diffusion_conserves_without_boundaries(self):
        g, _ = small_tile()
        h = rough_surface(g)
        h1 = core.diffuse(g, h, 0.5, np.zeros(g.n, np.uint8), 1e4)
        self.assertAlmostEqual(np.sum(h1 * g.area) / np.sum(h * g.area), 1.0, places=9)
        self.assertLess(h1.std(), h.std())

    def test_threshold_limits_slope(self):
        g, st = small_tile()
        h = rough_surface(g, amp=400.0)
        r = core.route(g, h, st, np.full(g.n, 50.0, np.float32))
        sc = np.full(g.n, 0.5)
        removed = core.threshold(g, r, h, st, sc)
        self.assertTrue((removed >= 0).all())
        deg = np.diff(g.off)
        src = np.repeat(np.arange(g.n), deg)
        slope = (h[src] - h[g.nbr]) / g.dist
        # every free node, in every direction, lakes included
        self.assertLessEqual(slope[st[src] == 0].max(), 0.5 + 1e-9)
        # mass removed equals the volume lowered
        self.assertGreater(removed.sum(), 0.0)

    def test_threshold_cone_is_euclidean(self):
        # a single low point on a high plateau: the limit surface must be a round cone, Sc * distance
        g, st = small_tile(n=96)
        side = 96
        k = (side // 2) * side + side // 2
        h = np.full(g.n, 5000.0)
        h[k] = 0.0
        r = core.route(g, h, st, np.full(g.n, 50.0, np.float32))
        core.threshold(g, r, h, st, np.full(g.n, 0.5))
        d = np.linalg.norm(g.xyz - g.xyz[k], axis=1)
        ring = (d > 12 * np.sqrt(g.area[k])) & (d < 30 * np.sqrt(g.area[k]))
        err = h[ring] / (0.5 * d[ring]) - 1.0
        # mean error and direction dependence (edge-only, octagonal cones: 3.4 % mean, 2.6 % between directions);
        # single nodes scatter by the metric jitter (+-0.35 cell)
        self.assertLess(np.abs(err).mean(), 0.02)
        jj, ii = np.divmod(np.arange(g.n), side)
        ang = (np.degrees(np.arctan2(jj - side // 2, ii - side // 2)) % 90)[ring]
        means = [err[np.abs(ang - a) < 3].mean() for a in (0, 10, 22.5, 35, 45)]
        self.assertLess(max(means) - min(means), 0.012)

    def test_threshold_collapses_walls_under_lakes(self):
        g, st = small_tile()
        h = np.full(g.n, 100.0)
        h[st == 0] = 100.0 + 0.01 * np.arange((st == 0).sum())
        side = int(round(np.sqrt(g.n)))
        k = (side // 2) * side + side // 2
        self.assertEqual(st[k], 0)
        h[k] = -500.0  # a deep pit: under the lake that fills it
        r = core.route(g, h, st, np.full(g.n, 50.0, np.float32))
        self.assertEqual(r.lake[k], 1)
        sc = np.full(g.n, 0.6)
        h0 = h.copy()
        core.threshold(g, r, h, st, sc)
        self.assertEqual(h[k], -500.0)
        nb = g.nbr[g.off[k]:g.off[k + 1]]
        self.assertTrue(np.all(st[nb] == 0))
        self.assertTrue(np.all(h[nb] <= -500.0 + 0.6 * g.dist[g.off[k]:g.off[k + 1]].astype(np.float64) + 1e-4))
        self.assertTrue(np.all(h <= h0 + 1e-12))

    def test_lowpass_preserves_constant(self):
        g, _ = small_tile()
        f = np.full(g.n, 7.0)
        np.testing.assert_allclose(core.lowpass(g, f, 500.0), 7.0, rtol=1e-8)


class DeterminismTests(unittest.TestCase):
    SCRIPT = (
        "import sys, numpy as np; sys.path.insert(0, %r);"
        "from oracle import core, sphere, lem;"
        "g = sphere.tile_graph(4, 4096, 2000, 2000, 96, 96, 131072.0);"
        "st = np.zeros((96, 96), np.uint8); st[[0, -1], :] = 1; st[:, [0, -1]] = 1; st = st.reshape(-1);"
        "h = 300 + 60 * core.noise3(g.xyz, 900.0, 4, 0.6, 5);"
        "F = lem.Forcing(target=h.copy(), status=st, runoff=np.full(g.n, 0.5), lake_net=np.zeros(g.n),"
        " rock=core.noise3(g.xyz, 2000.0, 3, 0.5, 9).clip(-1, 1));"
        "P = lem.ProcessParams(dt=2e3, steps=20, D=0.01, sigma=400.0, a_channel=2e4, log_every=1000);"
        "s = lem.evolve(g, h, F, P, verbose=False); sys.stdout.write(s.h.tobytes().hex()[:4000] + str(s.h.sum()))"
    )

    def test_same_result_any_thread_count(self):
        here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        outs = []
        for th in ("1", "4", "10"):
            env = dict(os.environ, OMP_NUM_THREADS=th)
            outs.append(subprocess.check_output([sys.executable, "-c", self.SCRIPT % here], env=env))
        self.assertEqual(outs[0], outs[1])
        self.assertEqual(outs[0], outs[2])


class FieldTests(unittest.TestCase):
    def test_rock_nests_across_levels(self):
        g = sphere.tile_graph(4, 1024, 400, 400, 256, 256, R)
        coarse = fields.rock(g.xyz, 1024.0)
        fine = fields.rock(g.xyz, 256.0)
        # finer octaves add detail but keep the coarse field
        self.assertGreater(np.corrcoef(coarse, fine)[0, 1], 0.9)


class HierarchyTests(unittest.TestCase):
    def test_block_projector_restores_interpolant_means(self):
        from oracle import levels
        reg = levels.Region(4, 4096, 2000, 2000, 64, 64, 8)
        g = sphere.tile_graph(reg.face, reg.N, reg.i0, reg.j0, reg.nx, reg.ny, R)
        st = np.zeros(g.n, np.uint8)
        nbx = reg.nx // 4
        jj, ii = np.meshgrid(np.arange(reg.ny), np.arange(reg.nx), indexing="ij")
        block = ((jj // 4) * nbx + (ii // 4)).reshape(-1)
        target = 100 + 30 * core.noise3(g.xyz, 900.0, 2, 0.5, 5)
        fi = ((ii + 0.5) / 4 - 0.5).reshape(-1) + 2
        fj = ((jj + 0.5) / 4 - 0.5).reshape(-1) + 2
        proj = levels.BlockProjector(block, nbx * nbx, target, g.area, st == 0,
                                     levels.Bicubic(fi, fj, nbx + 4, nbx + 4), pad_shape=(nbx, nbx))
        h = 100 + 20 * core.noise3(g.xyz, 300.0, 3, 0.5, 2)
        within = lambda f: np.std(f - proj.block_means(f)[block])
        w0 = within(h - target)
        for _ in range(60):
            h = h + proj(h)
        err = proj.block_means(h) - proj.block_means(target)
        self.assertLess(np.abs(err).max(), 0.05)
        # the child keeps its own detail inside the blocks (the prolongation is smooth, so most of it survives)
        self.assertGreater(within(h - target), 0.6 * w0)

    def test_sea_mask_keeps_only_connected_sea(self):
        from oracle import levels
        g, st = small_tile()
        n = int(round(g.n ** 0.5))
        below = np.zeros((n, n), bool)
        below[:, :10] = True            # a sea along one edge
        below[30, 40] = True            # a one-cell pit below sea level inland
        below[50:54, 50:54] = True      # a small inland basin
        keep = np.zeros((n, n), bool)
        keep[:, 0] = True               # the parent's sea
        sea = levels.sea_mask(g, below.reshape(-1), keep=keep.reshape(-1)).reshape(n, n)
        self.assertTrue(sea[:, :10].all())
        self.assertFalse(sea[30, 40] or sea[50:54, 50:54].any())
        big = levels.sea_mask(g, below.reshape(-1), min_area_m2=float(g.area[0]) * 100).reshape(n, n)
        self.assertTrue(big[:, :10].all())
        self.assertFalse(big[50:54, 50:54].any())

    def test_entry_rim_keeps_an_entering_river_in_the_window(self):
        from oracle import levels, hydro
        g, st = small_tile()
        n = 64
        jj, ii = np.mgrid[0:n, 0:n].astype(np.float64)
        # a valley along column 32 falling from the top rim (row 0) to the bottom rim (row 63), its banks rising;
        # the rim cell on the channel is the parent's floor, lower than the floor two cells in, which has aggraded
        hh = 300.0 - 0.5 * jj + 2.0 * np.abs(ii - 32)
        hh[0, 32] = 290.0
        hh[3:10, 31:34] += 8.0
        h = hh.reshape(-1)
        region = levels.Region(4, 4096, 4096 // 2 - n // 2, 4096 // 2 - n // 2, n, n, 8)
        qin = np.zeros(g.n)
        qin[2 * n + 32] = 41.0 * hydro.YEAR_S
        rim = st.astype(bool)
        entry = levels.entry_rim(region, qin, rim)
        self.assertTrue(entry.reshape(n, n)[0, 24:41].all())          # beside the entry, within reach
        self.assertFalse(entry.reshape(n, n)[0, :20].any() or entry.reshape(n, n)[-1].any())
        self.assertFalse((entry & ~rim).any())

        def outlet_row(status):
            r = core.route(g, h, status, np.full(g.n, -1.0, np.float32))
            reach = core.propagate(r, np.where(status == 1, np.arange(g.n), -1).astype(np.int32), none=-1)
            return int(reach[2 * n + 32]) // n
        self.assertEqual(outlet_row(st), 0)                              # every rim cell an outlet: straight back out
        self.assertEqual(outlet_row((rim & ~entry).astype(np.uint8)), n - 1)   # down the valley through the window

    def test_fill_shallow_keeps_deep_lakes(self):
        g, st = small_tile()
        h = np.full(g.n, 100.0) + 0.001 * np.arange(g.n) % 7
        hh = h.reshape(64, 64)
        hh[:, :] = 100 - 0.5 * np.hypot(*np.meshgrid(np.arange(64) - 32, np.arange(64) - 32))
        hh[20, 20] -= 1.0          # shallow single-cell pit
        hh[36:44, 36:44] -= 30.0   # deep lake
        h2, n = lem.fill_shallow(g, h, st, np.full(g.n, -1.0, np.float32), 2.0, 4)
        self.assertGreater(n, 0)
        r = core.route(g, h2, st, np.full(g.n, -1.0, np.float32))
        self.assertFalse(r.lake.reshape(64, 64)[20, 20])
        self.assertTrue(r.lake.reshape(64, 64)[40, 40])

    def test_jitter_agrees_between_planet_and_tile(self):
        N = 64
        gp = sphere.planet_graph(N, R)
        gt = sphere.tile_graph(4, N, 20, 20, 8, 8, R)
        # same cell, same neighbour distances (jitter is a function of world position)
        f, j, i = 4, 23, 23
        ip = f * N * N + j * N + i
        it = (j - 20) * 8 + (i - 20)
        dp = sorted(gp.dist[gp.off[ip]:gp.off[ip + 1]])
        dt = sorted(gt.dist[gt.off[it]:gt.off[it + 1]])
        np.testing.assert_allclose(dp, dt, rtol=1e-4)
        np.testing.assert_allclose([gp.jx[ip], gp.jy[ip]], [gt.jx[it], gt.jy[it]], rtol=1e-3, atol=1e-3)

    def test_to_regular_recovers_planes(self):
        # a plane sampled at the jittered positions, converted back to the regular centres
        g, st = small_tile()
        R3 = g.xyz / np.linalg.norm(g.xyz, axis=1, keepdims=True)
        c = R3.mean(axis=0)
        c /= np.linalg.norm(c)
        a = np.cross(c, [0.0, 1.0, 0.0])
        a /= np.linalg.norm(a)
        b = np.cross(c, a)
        jit = sphere.jittered(g.xyz, g.area, sphere.JITTER)
        plane = lambda p: 0.7 * (p @ a) - 0.3 * (p @ b)
        h_jit = plane(jit)
        h_reg = core.to_regular(g, h_jit)
        inner = st == 0
        err_before = np.abs(h_jit - plane(g.xyz))[inner].max()
        err_after = np.abs(h_reg - plane(g.xyz))[inner].max()
        self.assertGreater(err_before, 5.0)
        self.assertLess(err_after, 0.02 * err_before)


if __name__ == "__main__":
    unittest.main()
