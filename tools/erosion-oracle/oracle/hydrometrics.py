"""The lab's measurements of a level's water, ice and erosion: what the simulation made, in numbers that can be held
against real landscapes.

  python -m oracle.hydrometrics LEVEL_DIR [LEVEL_DIR ...]          (JSON to stdout)

Works on whole-planet levels (L0, L1) and on windows (a window: its core only, not its halo). Everything the lab
recorder saved (oracle/labrec.py, lab_*.npy) is used when present; without it (older runs such as t18) the lakes
and rivers are still measured, the history is not.

Lakes
  Each lake (water deeper than 0 at today's level, oracle/hydro.py): area, greatest and mean depth, volume, kind
  (1 overflowing, 2 closed by the climate, 3 dry pan), shoreline development SDI = perimeter / (2 sqrt(pi A)) (1 for
  a disc; real glacial lakes are 2-5+, though it grows with the map's resolution), elongation (the ratio of the
  two axes), and an origin from the run's own record:
    glacial_scour   ice lay on at least half of it and dug its deepest point below its outlet by at least half the
                    lake's depth (glacial erosion there minus at the outlet, over the run)
    glacial_other   ice lay on at least half of it (a basin the ice did not dig: a margin, a dam)
    sediment_dam    deposition raised its outlet above its deepest point by at least half the lake's depth (a fan,
                    a delta, a moraine)
  Hollows under today's ice are not counted (they are not lakes on the surface).
    tectonic        it lies in a sinking basin province
    closed          it does not overflow (the climate closes it)
    other           none of these
  Summary: count, share of land, area-weighted mean depth, size-frequency (power-law exponent tau of the area pdf
  by maximum likelihood above A_MIN_KM2, Clauset et al. 2009), counts by origin. With the recorder's
  lab_h_prefill.npy the same is measured on the ground before the final conditioning (fill_shallow): the lakes the
  simulation made, against the lakes it kept.

Ice (recorder only)
  Share of land under ice through time, how far towards the equator it reaches, warm-based (eroding) share, the
  time since each place was last under ice.

Erosion (recorder only)
  Depth removed by each process over the level's run, on land: fluvial, glacial, lateral, threshold hillslopes,
  diffusion; deposition.

Rivers
  Every river cell (today's discharge Q >= Q_RIVER m^3/s, not lake, not sea) gets a type from its slope over at least
  SLOPE_PATH_M downstream, the valley across it and its sediment:
    steep        S >= 0.03: step-pool (0.03-0.065) and cascade (> 0.065) channels (Montgomery and Buffington 1997;
                 ranges as given by Wohl and Merritt 2005). Reference 1.
    canyon       S < 0.03, walls at least CANYON_WALL_M high within 1 km on both sides: a confined, incised river
                 filling its valley floor. Reference 4.
    braided      S < 0.03, above the braided/meandering threshold S = 0.0125 Q_bf^-0.44 (Leopold and Wolman 1957,
                 0.06 Q^-0.44 with Q in ft^3/s; bankfull Q_bf = BANKFULL x mean Q, an assumption) and rich in
                 sediment (alluvium at least 1 m, or a glacier on at least 5 % of its catchment). Reference 2.
    meandering   below the threshold, on alluvium at least 1 m deep in an open valley (walls under OPEN_WALL_M
                 within 1 km). Reference 3.
    transitional the rest (plane-bed and pool-riffle reaches in partly confined valleys).
  Length by type (km, along the receiver tree), for Q >= Q_RIVER and Q >= Q_BIG.
  'Floor under 2 cells': the share of river length (Q >= 1) whose valley floor is narrower than two cells. The game
  draws the ground as a B-spline of these nodes, which fills such a floor and raises it (the 'pasted on' rivers).
"""
from __future__ import annotations

import json
import math
import os
import sys

import numpy as np

from . import levels, sphere

Q_RIVER = 0.25
Q_BIG = 5.0
SLOPE_PATH_M = 1000.0
CANYON_WALL_M = 100.0
OPEN_WALL_M = 30.0
BANKFULL = 3.0
A_MIN_KM2 = 0.46          # Cael and Seekell 2016 (corrigendum 2017): lake areas from 0.46 km^2 up follow a power law
QUATERNARY_FRAC = 0.87
ICE_COVER_M = 10.0
VALLEY_HALF_M = 1500.0    # half-width of the cross-section fitted for the valley shape
VALLEY_RELIEF_M = 60.0    # a valley's walls rise at least this much within VALLEY_HALF_M
GLACIATED_M = 50.0        # glacial erosion over the run that makes a valley 'glaciated'


class Level:
    """A level directory (whole planet or window), or a window cut out of a whole-planet level (planet=, region=)."""

    def __init__(self, d, region=None):
        self.dir = d
        self.meta = json.load(open(os.path.join(d, "meta.json")))
        self.R = float(self.meta.get("radius", levels.R_PLANET))
        reg = self.meta.get("region")
        self.cut = None
        if reg is None and region is not None:
            self.cut = region
            reg = region.to_dict()
        if reg is not None:
            self.region = levels.Region(**reg)
            r = self.region
            self.nf, self.ny, self.nx = 1, r.ny, r.nx
            x, y = r.xy()
            self.xyz = sphere.direction(r.face, x, y).reshape(-1, 3) * self.R
            xe = (np.arange(r.i0, r.i0 + r.nx + 1) / r.N) * 2 - 1
            ye = (np.arange(r.j0, r.j0 + r.ny + 1) / r.N) * 2 - 1
            X0, Y0 = np.meshgrid(xe[:-1], ye[:-1])
            X1, Y1 = np.meshgrid(xe[1:], ye[1:])
            self.area = (sphere.cell_solid_angle(X0, X1, Y0, Y1) * self.R ** 2).reshape(-1)
            self.core = r.core_mask().reshape(-1)
            self.dx = 2 * self.R / r.N
        else:
            self.region = None
            N = self.meta["N"]
            self.nf, self.ny, self.nx = 6, N, N
            self.xyz = sphere.planet_xyz(N, self.R)
            self.area = sphere.planet_area(N, self.R)
            self.core = np.ones(6 * N * N, bool)
            self.dx = 2 * self.R / N
        self.n = self.nf * self.ny * self.nx
        d3 = self.xyz / np.linalg.norm(self.xyz, axis=1, keepdims=True)
        self.lat = np.degrees(np.arcsin(np.clip(d3[:, 1], -1, 1)))
        self._cache = {}
        oc = self.load("ocean")
        self.ocean = oc.astype(bool) if oc is not None else np.zeros(self.n, bool)
        st = self.load("status")
        self.fixed = st.astype(bool) if st is not None else self.ocean
        self.land = ~self.fixed & self.core

    def has(self, name):
        return os.path.exists(os.path.join(self.dir, name + ".npy"))

    def load(self, name):
        if name in self._cache:
            return self._cache[name]
        p = os.path.join(self.dir, name + ".npy")
        if not os.path.exists(p):
            return None
        a = np.load(p, mmap_mode="r" if self.cut is not None else None)
        if self.cut is not None:
            r = self.cut
            N = self.meta["N"]
            a = np.asarray(a).reshape(6, N, N)[r.face, r.j0:r.j0 + r.ny, r.i0:r.i0 + r.nx].reshape(-1)
            if name in ("receiver", "receiver_erosion"):
                g = a.astype(np.int64)
                f, rem = g // (N * N), g % (N * N)
                jj, ii = rem // N - r.j0, rem % N - r.i0
                ok = (g >= 0) & (f == r.face) & (jj >= 0) & (jj < r.ny) & (ii >= 0) & (ii < r.nx)
                a = np.where(ok, jj * r.nx + ii, -1)
        a = np.asarray(a)
        self._cache[name] = a
        return a

    def grid(self, a):
        return np.asarray(a).reshape(self.nf, self.ny, self.nx)

    def lakes_json(self):
        p = os.path.join(self.dir, "lakes.json")
        return json.load(open(p)) if os.path.exists(p) and self.cut is None else None


# ----------------------------------------------------------------------------------------------------------------
# lakes

def _perimeter_edges(L, water, label):
    """Boundary edge length (m) between water and other cells, per lake label (4-neighbour, within a face)."""
    w = L.grid(water)
    lab = L.grid(label)
    dxc = L.grid(np.sqrt(L.area))
    out = np.zeros(int(label.max()) + 1 if label.size and label.max() >= 0 else 0)
    if out.size == 0:
        return out
    for ax in (1, 2):
        a = np.swapaxes(w, ax, 2)
        b = np.swapaxes(lab, ax, 2)
        s = np.swapaxes(dxc, ax, 2)
        e = a[..., 1:] != a[..., :-1]
        side = np.where(a[..., 1:], b[..., 1:], b[..., :-1])
        ln = 0.5 * (s[..., 1:] + s[..., :-1])
        m = e & (side >= 0)
        np.add.at(out, side[m], ln[m])
    return out


def lake_table(L, lake_depth, label, roots=None, kinds=None, ice_years=None, ero_glacial=None, deposit=None,
               basin=None, temp=None, ice_last=None, ice_now=None):
    water = (lake_depth > 0) & ~L.fixed
    if ice_now is not None:      # a hollow under today's ice is not a lake on the surface
        water &= ~ice_now
    lab = np.where(water, label, -1).astype(np.int64)
    if not np.any(lab >= 0):
        return []
    nl = int(lab.max()) + 1
    m = lab >= 0
    idx = np.nonzero(m)[0]
    li = lab[m]
    a = L.area[m]
    dep = lake_depth[m]
    area = np.bincount(li, a, nl)
    vol = np.bincount(li, a * dep, nl)
    maxd = np.zeros(nl)
    np.maximum.at(maxd, li, dep)
    cells = np.bincount(li, minlength=nl)
    incore = np.bincount(li, L.core[m].astype(float), nl)
    perim = _perimeter_edges(L, water, lab)
    perim = np.pad(perim, (0, max(0, nl - perim.size)))[:nl]
    # elongation from the positions' covariance (two largest eigenvalues of the 3D scatter)
    c = L.xyz[m]
    sw = np.bincount(li, minlength=nl).astype(float)
    mu = np.stack([np.bincount(li, c[:, k], nl) for k in range(3)], 1) / np.maximum(sw, 1)[:, None]
    dcen = c - mu[li]
    cov = np.zeros((nl, 3, 3))
    for p in range(3):
        for q in range(p, 3):
            v = np.bincount(li, dcen[:, p] * dcen[:, q], nl) / np.maximum(sw, 1)
            cov[:, p, q] = v
            cov[:, q, p] = v
    ev = np.linalg.eigvalsh(cov)
    elong = np.sqrt(np.maximum(ev[:, 2], 1e-9) / np.maximum(ev[:, 1], 1e-9))
    elong = np.where(cells >= 3, elong, 1.0)

    def mean_of(f):
        return np.bincount(li, a * f[m], nl) / np.maximum(area, 1e-9) if f is not None else np.full(nl, np.nan)

    def frac_of(f):
        return np.bincount(li, a * (f[m] > 0), nl) / np.maximum(area, 1e-9) if f is not None else np.zeros(nl)

    ice_share = frac_of(ice_years)
    gl = mean_of(ero_glacial)
    bas = mean_of(basin)
    tmp = mean_of(temp)
    last = np.full(nl, np.nan)
    if ice_last is not None:
        v = np.where(np.isnan(ice_last[m]), -np.inf, ice_last[m])
        lm = np.full(nl, -np.inf)
        np.maximum.at(lm, li, v)
        last = np.where(np.isfinite(lm), lm, np.nan)
    # the deepest cell of each lake
    order = np.lexsort((-dep, li))
    firsts = np.ones(order.size, bool)
    firsts[1:] = li[order][1:] != li[order][:-1]
    deepest = np.full(nl, -1, np.int64)
    deepest[li[order][firsts]] = idx[order][firsts]
    rows = []
    for l in range(nl):
        if cells[l] == 0 or incore[l] < 0.5 * cells[l]:
            continue
        kind = int(kinds[l]) if kinds is not None and l < len(kinds) else 0
        root = int(roots[l]) if roots is not None and l < len(roots) and roots[l] >= 0 else -1
        dp = int(deepest[l])
        # what made the basin: the ice dug its floor deeper than its outlet (differential glacial erosion), or
        # deposition raised its outlet above its floor (a fan, a delta, a moraine), by at least half its depth
        scour = float(ero_glacial[dp] - ero_glacial[root]) if (ero_glacial is not None and root >= 0) else 0.0
        dam = float(deposit[root] - deposit[dp]) if (deposit is not None and root >= 0) else 0.0
        if ice_share[l] >= 0.5 and scour >= 0.5 * maxd[l] and maxd[l] > 0:
            origin = "glacial_scour"
        elif ice_share[l] >= 0.5:
            origin = "glacial_other"
        elif dam >= 0.5 * maxd[l] and dam > 0:
            origin = "sediment_dam"
        elif np.isfinite(bas[l]) and bas[l] >= 0.3:
            origin = "tectonic"
        elif kind >= 2:
            origin = "closed"
        else:
            origin = "other"
        A = area[l]
        rows.append({"label": l, "cells": int(cells[l]), "area_km2": A / 1e6, "max_depth_m": float(maxd[l]),
                     "mean_depth_m": float(vol[l] / max(A, 1e-9)), "volume_km3": float(vol[l] / 1e9), "kind": kind,
                     "sdi": float(perim[l] / (2 * math.sqrt(math.pi * A))) if A > 0 else 1.0,
                     "elongation": float(elong[l]), "ice_share": float(ice_share[l]),
                     "glacial_erosion_m": None if not np.isfinite(gl[l]) else float(gl[l]),
                     "glacial_scour_below_outlet_m": scour, "outlet_raised_by_deposit_m": dam, "temp_c": None if not np.isfinite(tmp[l]) else float(tmp[l]),
                     "ice_last_myr": None if not np.isfinite(last[l]) else float(last[l]), "origin": origin})
    return rows


def powerlaw_tau(areas_km2, amin=A_MIN_KM2):
    """Maximum-likelihood exponent of a continuous power-law pdf p(A) ~ A^-tau for A >= amin (Clauset et al.
    2009), with its standard error. (None, n) when fewer than 10 lakes are that large."""
    a = np.asarray([x for x in areas_km2 if x >= amin], np.float64)
    n = a.size
    if n < 10:
        return None, None, n
    tau = 1.0 + n / np.sum(np.log(a / amin))
    return float(tau), float((tau - 1.0) / math.sqrt(n)), int(n)


def lake_summary(L, rows):
    land_km2 = float(L.area[L.land].sum() / 1e6)
    if not rows:
        return {"count": 0, "land_km2": land_km2, "lake_share_of_land": 0.0}
    A = np.array([r["area_km2"] for r in rows])
    D = np.array([r["max_depth_m"] for r in rows])
    V = np.array([r["volume_km3"] for r in rows])
    amin = max(A_MIN_KM2, 3.0 * float(np.median(L.area)) / 1e6)   # a lake of one or two cells has no shape
    tau, err, ntail = powerlaw_tau(A, amin)
    out = {"count": len(rows), "count_ge_1km2": int((A >= 1).sum()), "land_km2": land_km2,
           "lake_km2": float(A.sum()), "lake_share_of_land": float(A.sum() / max(land_km2, 1e-9)),
           "mean_depth_m_area_weighted": float(V.sum() * 1e3 / max(A.sum(), 1e-9)),
           "max_depth_m": float(D.max()), "max_depth_p50": float(np.median(D)),
           "max_depth_p90": float(np.percentile(D, 90)),
           "lakes_deeper_than_20m": int((D > 20).sum()), "lakes_deeper_than_100m": int((D > 100).sum()),
           "size_tau": tau, "size_tau_err": err, "size_tail_n": ntail, "size_amin_km2": amin,
           "sdi_p50": float(np.median([r["sdi"] for r in rows])),
           "elongation_p50": float(np.median([r["elongation"] for r in rows])),
           "by_origin": {}, "by_kind": {}}
    for r in rows:
        o = out["by_origin"].setdefault(r["origin"], {"count": 0, "km2": 0.0})
        o["count"] += 1
        o["km2"] += r["area_km2"]
        k = out["by_kind"].setdefault(str(r["kind"]), 0)
        out["by_kind"][str(r["kind"])] = k + 1
    return out


def prefill_hydrology(L):
    """Today's lakes on the ground before the final conditioning (lab_h_prefill.npy), cached beside the level."""
    from . import climate, hydro
    cache = os.path.join(L.dir, "lab_prefill_hydro.npz")
    if os.path.exists(cache):
        z = np.load(cache, allow_pickle=True)
        return {k: z[k] for k in z.files}
    h = L.load("lab_h_prefill").astype(np.float64)
    if L.region is not None:
        r = L.region
        g = sphere.tile_graph(r.face, r.N, r.i0, r.j0, r.nx, r.ny, L.R)
        parent = levels.open_parent(L.meta["parent"])
        inflow = levels._today_inflow(parent, r)
        status = L.load("status").astype(np.uint8)
    else:
        g = sphere.planet_graph(L.meta["N"], L.R)
        inflow = None
        status = L.ocean.astype(np.uint8)
    wb = climate.water_balance(L.load("temp").astype(np.float64), L.load("hum").astype(np.float64))
    hy = hydro.hydrology(g, h, status, wb["R"], wb["lake_net"], sea_level=levels.SEA, inflow=inflow)
    out = {"lake_depth": hy["lake_depth"].astype(np.float32), "lake_label": hy["lake_label"],
           "lake_kind": hy["lake_kind"], "lake_roots": hy["lake_roots"]}
    np.savez_compressed(cache, **out)
    return out


# ----------------------------------------------------------------------------------------------------------------
# rivers

def _accumulate_fast(rcv, w):
    """Downstream accumulation by generations (each generation's donors are final before they pass on)."""
    n = rcv.size
    acc = np.asarray(w, np.float64).copy()
    valid = rcv >= 0
    indeg = np.bincount(rcv[valid], minlength=n)
    front = np.nonzero(indeg == 0)[0]
    while front.size:
        r = rcv[front]
        ok = r >= 0
        np.add.at(acc, r[ok], acc[front[ok]])
        u, c = np.unique(r[ok], return_counts=True)
        indeg[u] -= c
        front = u[indeg[u] == 0]
    return acc


def _bilinear(a, x, y):
    x = np.clip(x, 0, a.shape[1] - 1.001)
    y = np.clip(y, 0, a.shape[0] - 1.001)
    i = np.floor(x).astype(np.int64)
    j = np.floor(y).astype(np.int64)
    tx, ty = x - i, y - j
    return (a[j, i] * (1 - tx) + a[j, i + 1] * tx) * (1 - ty) + (a[j + 1, i] * (1 - tx) + a[j + 1, i + 1] * tx) * ty


def river_types(L, q_min=Q_RIVER):
    h = L.load("h").astype(np.float64)
    Q = L.load("Q_m3s").astype(np.float64)
    rcv = L.load("receiver").astype(np.int64)
    ld = L.load("lake_depth").astype(np.float64)
    allu = L.load("alluvium")
    allu = np.zeros(L.n) if allu is None else allu.astype(np.float64)
    surf = h + ld
    lake = ld > 0
    river = (Q >= q_min) & L.land & ~lake & (rcv >= 0)
    ice = ice_now(L)
    if ice is not None:          # meltwater under today's ice is not a river on the surface
        river &= ~ice
    ridx = np.nonzero(river)[0]
    out = {"type": np.full(L.n, -1, np.int8)}
    if ridx.size == 0:
        return out, {}
    step = np.linalg.norm(L.xyz[ridx] - L.xyz[rcv[ridx]], axis=1)
    # slope over at least SLOPE_PATH_M downstream (to a lake or the sea at the latest)
    cur = ridx.copy()
    dist = np.zeros(ridx.size)
    stop = L.fixed | lake
    for _ in range(256):
        act = (dist < SLOPE_PATH_M) & (rcv[cur] >= 0) & ~stop[cur]
        if not act.any():
            break
        nx_ = rcv[cur[act]]
        dist[act] += np.linalg.norm(L.xyz[cur[act]] - L.xyz[nx_], axis=1)
        cur[act] = nx_
    S = np.where(dist > 0, (surf[ridx] - surf[cur]) / np.maximum(dist, 1e-9), 0.0)
    S = np.maximum(S, 0.0)
    # valley across the river (same face), walls within 1 km and the floor's width
    k1 = max(1, int(round(1000.0 / L.dx)))
    K = max(k1, 4)
    fj = ridx // L.nx % L.ny
    fi = ridx % L.nx
    ff = ridx // (L.nx * L.ny)
    rj = rcv[ridx] // L.nx % L.ny
    ri = rcv[ridx] % L.nx
    rf = rcv[ridx] // (L.nx * L.ny)
    dxv = (ri - fi).astype(np.float64)
    dyv = (rj - fj).astype(np.float64)
    ln = np.hypot(dxv, dyv)
    same = (rf == ff) & (ln > 0) & (ln < 2)
    px = np.where(same, -dyv / np.maximum(ln, 1e-9), 0.0)
    py = np.where(same, dxv / np.maximum(ln, 1e-9), 0.0)
    hg = L.grid(h)
    rise = np.zeros((ridx.size, K))
    for f in np.unique(ff):
        s = (ff == f) & same
        a = hg[f]
        for k in range(1, K + 1):
            r1 = _bilinear(a, fi[s] + k * px[s], fj[s] + k * py[s])
            r2 = _bilinear(a, fi[s] - k * px[s], fj[s] - k * py[s])
            rise[s, k - 1] = 0.5 * (r1 + r2) - h[ridx[s]]
    wall = np.where(same, np.minimum(rise[:, k1 - 1], 1e9), np.nan)
    thr = np.maximum(2.0, 0.1 * rise[:, K - 1])
    first = np.argmax(rise >= thr[:, None], axis=1) + 1
    first = np.where(np.any(rise >= thr[:, None], axis=1), first, K + 1)
    narrow = same & (first == 1)
    # glaciers upstream (today's ice): share of the catchment
    ice_up = np.zeros(ridx.size)
    if ice is not None:
        icem = ice & ~L.fixed
        acc_a = _accumulate_fast(rcv, L.area)
        acc_i = _accumulate_fast(rcv, L.area * icem)
        ice_up = acc_i[ridx] / np.maximum(acc_a[ridx], 1e-9)
    q = Q[ridx]
    s_lw = 0.0125 * np.maximum(BANKFULL * q, 1e-6) ** -0.44
    al = allu[ridx]
    steep = S >= 0.03
    canyon = ~steep & (np.nan_to_num(wall, nan=0) >= CANYON_WALL_M)
    braided = ~steep & ~canyon & (S >= s_lw) & ((al >= 1.0) | (ice_up >= 0.05))
    meander = ~steep & ~canyon & ~braided & (np.nan_to_num(wall, nan=1e9) < OPEN_WALL_M) & (al >= 1.0)
    t = np.full(ridx.size, 4, np.int8)     # transitional
    t[meander] = 3
    t[braided] = 2
    t[canyon] = 1
    t[steep] = 0
    out["type"][ridx] = t
    out["slope"] = np.zeros(L.n, np.float32)
    out["slope"][ridx] = S
    names = ["steep", "canyon", "braided", "meandering", "transitional"]
    big = q >= Q_BIG
    q1 = q >= 1.0
    summ = {"km_total": float(step.sum() / 1e3), "km_Q_big": float(step[big].sum() / 1e3), "q_big": Q_BIG,
            "km_by_type": {nm: float(step[t == k].sum() / 1e3) for k, nm in enumerate(names)},
            "km_by_type_Q_big": {nm: float(step[(t == k) & big].sum() / 1e3) for k, nm in enumerate(names)},
            "cascade_km": float(step[S >= 0.065].sum() / 1e3),
            "floor_under_2_cells_share_Q1": float(step[narrow & q1].sum() / max(step[same & q1].sum(), 1e-9)),
            "slope_p50": float(np.median(S)), "max_Q_m3s": float(q.max())}
    return out, summ


# ----------------------------------------------------------------------------------------------------------------
# ice and erosion

def ice_now(L):
    """Today's ice: thickness of at least ICE_COVER_M where the level carries ice as a state (oracle/ice.py), else
    where the old glacier rule routes ice (flux > 0). None without either."""
    H = L.load("ice_H")
    if H is not None:
        return H >= ICE_COVER_M
    q = L.load("ice_flux")
    return None if q is None else q > 0


def ice_summary(L):
    p = os.path.join(L.dir, "lab_series.json")
    if not os.path.exists(p):
        ice = ice_now(L)
        if ice is None:
            return None
        m = L.land
        return {"final_ice_land_frac": float(L.area[m & ice].sum() / L.area[m].sum()), "history": False}
    s = json.load(open(p))
    ser = s["series"]
    t = np.array([r["t_myr"] for r in ser])
    f = np.array([r["ice_land_frac"] for r in ser])
    hist_myr = s["history_years"] / 1e6
    q = t >= QUATERNARY_FRAC * hist_myr
    limn = [r["ice_eq_limit_n"] for r in ser]
    lims = [r["ice_eq_limit_s"] for r in ser]
    out = {"history": True, "final_ice_land_frac": float(f[-1]), "max_ice_land_frac": float(f.max()),
           "min_ice_land_frac": float(f.min()),
           "quaternary_min": float(f[q].min()) if q.any() else None,
           "quaternary_max": float(f[q].max()) if q.any() else None,
           "eq_limit_n_final": limn[-1], "eq_limit_s_final": lims[-1],
           "eq_limit_n_min": min([x for x in limn if x is not None], default=None),
           "eq_limit_s_max": max([x for x in lims if x is not None], default=None)}
    # advances and retreats: crossings of the mid-level of the ice share through the Quaternary
    if q.sum() > 2:
        fq = f[q]
        mid = 0.5 * (fq.min() + fq.max())
        if fq.max() - fq.min() > 0.02:
            above = fq > mid
            out["quaternary_retreats"] = int(np.sum(above[:-1] & ~above[1:]))
        else:
            out["quaternary_retreats"] = 0
    last = L.load("lab_ice_last_myr")
    if last is not None:
        m = L.land & np.isfinite(last)
        now = t[-1]
        out["land_ever_glaciated_frac"] = float(L.area[m].sum() / L.area[L.land].sum())
        ice_now = (now - last) < 1e-3
        out["land_deglaciated_frac"] = float(L.area[m & ~ice_now].sum() / L.area[L.land].sum())
        if np.any(m & ~ice_now):
            out["deglaciated_since_kyr_p50"] = float(np.median((now - last[m & ~ice_now]) * 1e3))
    return out


def erosion_summary(L):
    if not L.has("lab_ero_fluvial"):
        return None
    m = L.land
    a = L.area[m]
    out = {}
    for k in ("fluvial", "glacial", "lateral", "threshold", "diffusion"):
        v = L.load(f"lab_ero_{k}")[m].astype(np.float64)
        out[k + "_mean_m"] = float(np.average(v, weights=a))
        out[k + "_p99_m"] = float(np.percentile(v, 99))
    dep = L.load("lab_deposit")[m].astype(np.float64)
    out["deposit_mean_m"] = float(np.average(dep, weights=a))
    return out


def glacier_summary(L):
    """The ice as a state (oracle/ice.py): today's cover and volume, its thickness, how much of its time it spent
    warm-based, how fast it slid, what it dug and what it left (till, moraines). None for levels without it."""
    H = L.load("ice_H")
    if H is None:
        return None
    m = L.land
    a = L.area
    H = H.astype(np.float64)
    on = m & (H >= ICE_COVER_M)
    out = {"ice_land_frac": float(a[on].sum() / a[m].sum()),
           "volume_km3": float(np.sum(H[m] * a[m]) / 1e9),
           "H_p50": float(np.median(H[on])) if on.any() else 0.0,
           "H_p90": float(np.percentile(H[on], 90)) if on.any() else 0.0,
           "H_max": float(H[m].max())}
    yrs, wyrs = L.load("lab_ice_years"), L.load("lab_warm_ice_years")
    if yrs is not None:
        ever = m & (yrs > 0)
        out["ever_land_frac"] = float(a[ever].sum() / a[m].sum())
        if ever.any():
            out["warm_time_share"] = float(np.sum(wyrs[ever] * a[ever]) / max(np.sum(yrs[ever] * a[ever]), 1e-9))
    hm = L.load("lab_ice_H_max")
    if hm is not None:
        out["H_max_ever"] = float(hm[m].max())
    ub = L.load("lab_ub_max")
    if ub is not None and yrs is not None and np.any(m & (yrs > 0)):
        u = ub[m & (yrs > 0)]
        out["ub_max_p50"] = float(np.median(u))
        out["ub_max_p90"] = float(np.percentile(u, 90))
    eg = L.load("lab_ero_glacial")
    if eg is not None:
        e = eg[m].astype(np.float64)
        out["glacial_m_mean_land"] = float(np.average(e, weights=a[m]))
        if yrs is not None and np.any(m & (yrs > 0)):
            ee = eg[m & (yrs > 0)]
            out["glacial_m_p50_glaciated"] = float(np.median(ee))
            out["glacial_m_p99_glaciated"] = float(np.percentile(ee, 99))
        out["glacial_m_max"] = float(e.max())
    till = L.load("lab_till")
    if till is not None:
        tl = till[m].astype(np.float64)
        out["till_m_mean_land"] = float(np.average(tl, weights=a[m]))
        out["till_m_max"] = float(tl.max())
        out["till_ge_10m_land_frac"] = float(a[m][tl >= 10.0].sum() / a[m].sum())
    return out


def valley_shape(L, q_min=Q_RIVER, per_cell=False):
    """Cross-section shape of the valleys: at each valley-floor cell (drainage Q >= q_min, not lake, not sea) the
    ground across the flow, both sides averaged, rises as z ~ x^b over VALLEY_HALF_M. b about 1 is a V (rivers),
    about 2 a parabolic U (glacial troughs; Graf 1970, Harbor 1992, Pattyn and Van Huele 1998). Only valleys with
    walls of at least VALLEY_RELIEF_M, on levels fine enough to resolve them (cells <= 500 m). Split by the run's
    glacial erosion: glaciated (>= GLACIATED_M) and never under ice. per_cell: also (cells, b) for pictures."""
    if L.dx > 500.0:
        return (None, None, None) if per_cell else None
    h = L.load("h").astype(np.float64)
    Q = L.load("Q_m3s").astype(np.float64)
    rcv = L.load("receiver").astype(np.int64)
    ld = L.load("lake_depth").astype(np.float64)
    cell = (Q >= q_min) & L.land & ~(ld > 0) & (rcv >= 0)
    ridx = np.nonzero(cell)[0]
    if ridx.size == 0:
        return (None, None, None) if per_cell else None
    K = max(3, int(round(VALLEY_HALF_M / L.dx)))
    fj = ridx // L.nx % L.ny
    fi = ridx % L.nx
    ff = ridx // (L.nx * L.ny)
    rj = rcv[ridx] // L.nx % L.ny
    ri = rcv[ridx] % L.nx
    rf = rcv[ridx] // (L.nx * L.ny)
    dxv = (ri - fi).astype(np.float64)
    dyv = (rj - fj).astype(np.float64)
    ln = np.hypot(dxv, dyv)
    same = (rf == ff) & (ln > 0) & (ln < 2)
    px = np.where(same, -dyv / np.maximum(ln, 1e-9), 0.0)
    py = np.where(same, dxv / np.maximum(ln, 1e-9), 0.0)
    hg = L.grid(h)
    rise = np.full((ridx.size, K), np.nan)
    for f in np.unique(ff):
        s = (ff == f) & same
        for k in range(1, K + 1):
            r1 = _bilinear(hg[f], fi[s] + k * px[s], fj[s] + k * py[s])
            r2 = _bilinear(hg[f], fi[s] - k * px[s], fj[s] - k * py[s])
            rise[s, k - 1] = 0.5 * (r1 + r2) - h[ridx[s]]
    x = np.log(np.arange(1, K + 1) * L.dx)
    ok = same & (np.nan_to_num(rise[:, -1]) >= VALLEY_RELIEF_M)
    lr = np.log(np.maximum(rise, 1e-3))
    w = (rise > 1.0) & ok[:, None]
    nw = w.sum(1)
    xm = np.where(nw > 0, (w * x).sum(1) / np.maximum(nw, 1), 0.0)
    ym = np.where(nw > 0, (w * lr).sum(1) / np.maximum(nw, 1), 0.0)
    sxx = (w * (x - xm[:, None]) ** 2).sum(1)
    sxy = (w * (x - xm[:, None]) * (lr - ym[:, None])).sum(1)
    fit = ok & (nw >= 3) & (sxx > 0)
    b = np.where(fit, sxy / np.maximum(sxx, 1e-12), np.nan)
    eg = L.load("lab_ero_glacial")
    yrs = L.load("lab_ice_years")
    groups = {"all": fit}
    if eg is not None:
        groups["glaciated"] = fit & (eg[ridx] >= GLACIATED_M)
    if yrs is not None:
        groups["never_ice"] = fit & (yrs[ridx] <= 0)
    out = {"half_width_m": float(K * L.dx)}
    for nm, sel in groups.items():
        v = b[sel]
        out[nm] = {"n": int(v.size), "b_p50": float(np.median(v)) if v.size else None,
                   "u_share": float(np.mean(v >= 1.5)) if v.size else None}
    if per_cell:
        return out, ridx[fit], b[fit]
    return out


# ----------------------------------------------------------------------------------------------------------------
# terrain character (the owner's rule: keep t18's look and feel): the same measures as oracle/landform.py, on any
# Level (also a window cut out of a planet level), so a lab run's drift from the baseline is a number

def landform_summary(L, q_min=1.0):
    from .landform import CLASSES, RELIEF_RADIUS_M, _maxmin_filter
    h = L.grid(L.load("h").astype(np.float64))
    land = L.grid(L.land)
    lake = L.grid(L.load("lake_depth") > 0)
    rr = max(1, int(round(RELIEF_RADIUS_M / L.dx)))
    rel, slo = [], []
    margin = 10 if L.region is None else 0
    for f in range(L.nf):
        mx, mn = _maxmin_filter(h[f], rr)
        gy, gx = np.gradient(h[f], L.dx)
        sel = land[f].copy()
        if margin:
            inner = np.zeros_like(sel)
            inner[margin:-margin, margin:-margin] = True
            sel &= inner
        rel.append((mx - mn)[sel])
        slo.append(np.hypot(gx, gy)[sel & ~lake[f]])
    rel = np.concatenate(rel)
    slo = np.concatenate(slo)
    out = {"relief_p10": float(np.percentile(rel, 10)), "relief_p50": float(np.percentile(rel, 50)),
           "relief_p90": float(np.percentile(rel, 90)),
           "relief_classes": {c: float(((rel >= lo) & (rel < hi)).mean()) for c, lo, hi in CLASSES},
           "slope_p50": float(np.percentile(slo, 50)), "slope_p90": float(np.percentile(slo, 90)),
           "mean_h_land": float(np.average(L.load("h")[L.land], weights=L.area[L.land]))}
    return out


# ----------------------------------------------------------------------------------------------------------------

def measure(level_dir, region=None):
    L = Level(level_dir, region)
    res = {"level": level_dir, "cut": region.to_dict() if region is not None else None, "cellM": L.dx,
           "land_km2": float(L.area[L.land].sum() / 1e6)}
    lj = L.lakes_json()
    kinds = [x["kind"] for x in lj] if lj else None
    roots = [x["root"] for x in lj] if lj else None
    common = dict(ice_years=L.load("lab_ice_years"), ero_glacial=L.load("lab_ero_glacial"),
                  deposit=L.load("lab_deposit"), basin=L.load("prov_basin"), temp=L.load("temp"),
                  ice_last=L.load("lab_ice_last_myr"))
    inow = ice_now(L)
    if common["ice_years"] is None and inow is not None:
        common["ice_years"] = inow.astype(np.float32)
    if inow is not None:
        common["ice_now"] = inow
    rows = lake_table(L, L.load("lake_depth").astype(np.float64), L.load("lake_label"), roots, kinds, **common)
    res["lakes_kept"] = lake_summary(L, rows)
    res["lake_rows_kept"] = rows
    if L.has("lab_h_prefill") and L.cut is None:
        hy = prefill_hydrology(L)
        rows_p = lake_table(L, hy["lake_depth"].astype(np.float64), hy["lake_label"], list(hy["lake_roots"]),
                            list(hy["lake_kind"]), **common)
        res["lakes_made"] = lake_summary(L, rows_p)
        res["lake_rows_made"] = rows_p
    _, rs = river_types(L)
    res["rivers"] = rs
    res["landform"] = landform_summary(L)
    res["ice"] = ice_summary(L)
    res["glaciers"] = glacier_summary(L)
    res["valleys"] = valley_shape(L)
    res["erosion"] = erosion_summary(L)
    return res


def main(argv):
    out = [measure(d) for d in argv]
    for r in out:
        r.pop("lake_rows_kept", None)
        r.pop("lake_rows_made", None)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main(sys.argv[1:])
