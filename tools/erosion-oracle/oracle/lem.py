"""Landscape evolution on a Graph: stream power with sediment, hillslopes, lakes, and low-pass projection.

The projection is what links a level to the level above (or, at the top, to the game's macro relief):
after every step the low-pass (scale sigma) of the surface is pulled back to the low-pass of the target.
Erosion therefore only reshapes wavelengths shorter than ~sigma, and the amount added back is the rock uplift
that holds the large-scale shape. Valleys, ridges, river networks, floodplains and lakes below sigma are made
by the processes, not inherited.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field, asdict

import numpy as np

from . import core


@dataclass
class ProcessParams:
    dt: float = 20e3                # years per step
    steps: int = 500
    K: float = 1.0e-5               # erodibility, yr^-1 m^(1-2m) with Aeff in m^2
    m: float = 0.45                 # area exponent (n = 1)
    G: float = 1.0                  # deposition coefficient (0 = detachment limited)
    p_ref: float = 1.0              # reference runoff (m/yr): Aeff = Q / p_ref
    D: float = 0.0                  # hillslope diffusivity, m^2/yr
    sc: float = 0.8                 # critical hillslope gradient (tan of the threshold angle)
    sc_rock: float = 0.35           # relative change of sc with rock hardness
    p_hill: float = 1.1             # multiple-flow exponent on hillslopes
    channel_routing: str = "dinf"   # "dinf" (D-infinity) or "d8" (steepest neighbour) in channels
    a_channel: float = 2.0e6        # Aeff (m^2) above which flow is single-direction (channels)
    a_crit: float = 0.0             # channel-head Aeff (m^2): incision x a^2/(a^2 + a_crit^2), so hillslopes
                                    # below it are shaped by diffusion and the threshold slope, not by rills
    rock_amp: float = 0.6           # amplitude of log10-ish erodibility variation (natural log units)
    sigma: float = 6000.0           # projection scale (m)
    relax: float = 1.0              # projection strength per application (1 = full)
    proj_every: int = 1             # apply the projection every this many steps
    proj_passes: int = 4            # screened-Poisson passes of the low-pass (4 ~ Gaussian)
    lake_evaporation: bool = True   # terminal lakes during evolution
    sed_iters: int = 3              # Gauss-Seidel iterations of the sediment coupling
    fill_depth: float = 2.0         # final conditioning: depressions shallower than this (m) are filled
    fill_cells: int = 4             # ... and depressions of at most this many cells, at any depth
    log_every: int = 50
    route_before_uplift: bool = True  # erode with the network of the surface before this step's uplift
    settle_steps: int = 0           # extra steps with dt halving each time (off: they leave dams the rivers
                                    # cannot cut in the short steps; the final coupling step is used instead)
    lateral: float = 0.0            # lateral bank erosion, relative to the river's incision capacity (0: off;
                                    # Forcing.rock_params sets it per node)

    def to_dict(self):
        return asdict(self)


@dataclass
class Forcing:
    target: np.ndarray              # target surface for the projection (fixed nodes hold their base level)
    status: np.ndarray              # uint8, 1 = fixed base level (ocean, tile rim)
    runoff: np.ndarray              # erosion-climate runoff, m/yr
    lake_net: np.ndarray            # lake net evaporation, m/yr (positive = loss)
    rock: np.ndarray                # rock field in [-1, 1]: +1 soft (erodible), -1 hard
    inflow: np.ndarray | None = None  # extra discharge injected per node, m^3/yr (tiles: water from outside)
    sed_inflow: np.ndarray | None = None  # extra sediment injected per node, m^3/yr
    floor: np.ndarray | None = None  # lowest allowed height for free nodes (e.g. just above sea level)
    projector: object | None = None  # callable(h) -> height increment; default: low-pass towards target
    strength: np.ndarray | None = None  # hillslope-scale rock strength s (fields.strength): Sc x (1 + s), K x e^-s
    uplift_rate: object | None = None   # callable(t_frac) -> rock uplift rate (m/yr) per node, in place of the
                                        # projection (a level of its own, not coupled to a target)
    rock_params: object | None = None   # callable(rock_z) -> tectonics.NodeParams: K, sc, D, G and lat per node from
                                        # the rock at the rock-frame elevation rock_z = h - uplift so far - uplift0
    uplift0: np.ndarray | None = None   # uplift before this level (m), for the rock frame
    runoff_fn: object | None = None     # callable(h) -> (runoff, lake_net) m/yr: a climate that follows the surface
                                        # (climate.relief_climate), recomputed every step in place of runoff
    boundary_fn: object | None = None   # callable(t_frac) -> heights the fixed nodes hold at that point of the run
                                        # (a window's rim follows its parent through the run), in place of target
    snapshot_t_frac: float | None = None  # keep the state (regular-centre heights, uplift so far) when the run
                                          # reaches this fraction: where a child level starts its own run
    glacier_fn: object | None = None    # callable(h, t_frac) -> (ice mass balance m/yr, warm 0..1: how much the
                                        # ice erodes) per node, with attributes erosion, lateral and ref
                                        # (tectonics.GlacierClimate): glaciers


@dataclass
class State:
    h: np.ndarray
    routing: core.Routing | None = None
    Q: np.ndarray | None = None          # discharge, m^3/yr (erosion climate)
    qs: np.ndarray | None = None         # sediment flux, m^3/yr
    alluvium: np.ndarray | None = None   # deposited sediment thickness, m
    uplift: np.ndarray | None = None     # mean projection uplift rate over the run, m/yr
    history: list = field(default_factory=list)
    filled_cells: int = 0
    breached_cells: int = 0
    snapshot: dict | None = None         # {"h", "uplift_sum", "t_frac"} at Forcing.snapshot_t_frac
    ice: np.ndarray | None = None        # glacier ice flux (m^3/yr) at the last step (Forcing.glacier_fn)


def _lake_loss(g, r, lake_net):
    label, roots = core.lakes(g, r)
    loss = np.zeros(g.n)
    if roots.size:
        m = label >= 0
        area = np.bincount(label[m], weights=g.area[m], minlength=roots.size)
        net = np.bincount(label[m], weights=(g.area * lake_net)[m], minlength=roots.size)
        loss[roots] = np.maximum(net, 0.0)
        del area
    return loss


def fill_shallow(g, h, fixed, pexp, max_depth, max_cells):
    """Fill closed depressions that are shallower than max_depth or at most max_cells cells to their spill
    level (sediment fill). Deeper and larger depressions stay as lakes. Returns new heights and the count."""
    r = core.route(g, h, fixed, pexp)
    label, roots = core.lakes(g, r)
    if roots.size == 0:
        return h, 0
    m = label >= 0
    depth = r.hf - h
    maxd = np.zeros(roots.size)
    np.maximum.at(maxd, label[m], depth[m])
    cells = np.bincount(label[m], minlength=roots.size)
    small = (maxd < max_depth) | (cells <= max_cells)
    sel = m & small[np.where(m, label, 0)]
    h = h.copy()
    h[sel] = r.hf[sel]
    return h, int(sel.sum())


def breach_new_pits(g, h, fixed, pexp, lake_before, up, iters=3, slope=1e-4):
    """Cut an outlet through depressions that a final coupling increment created (a river keeps its course
    through rising ground). A depression counts as new when fewer than half of its cells were lake before the
    increment. Its outlet path (deepest cell -> flood parents -> spill cell -> downstream receivers) is lowered
    to fall from the deepest cell at a tiny gradient, if the cut is no deeper than 1 m + 2 x the largest
    increment on the path and in the depression; otherwise it stays a lake. Returns new heights and cells cut."""
    h = h.copy()
    cut_total = 0
    for _ in range(iters):
        r = core.route(g, h, fixed, pexp)
        label, roots = core.lakes(g, r)
        if roots.size == 0:
            break
        m = label >= 0
        lab = label[m]
        nodes = np.nonzero(m)[0]
        was = np.bincount(lab, weights=lake_before[nodes].astype(np.float64), minlength=roots.size)
        cnt = np.bincount(lab, minlength=roots.size)
        new = was < 0.5 * cnt
        if not new.any():
            break
        # deepest member and largest |increment| per lake
        order = np.lexsort((h[nodes], lab))
        first = np.ones(order.size, bool)
        first[1:] = lab[order][1:] != lab[order][:-1]
        deepest = np.full(roots.size, -1, np.int64)
        deepest[lab[order][first]] = nodes[order][first]
        upmax = np.zeros(roots.size)
        np.maximum.at(upmax, lab, np.abs(up[nodes]))
        changed = 0
        for l in np.nonzero(new)[0]:
            mnode = int(deepest[l])
            level = h[mnode]
            path = [mnode]
            k = mnode
            while r.lake[k] and r.parent[k] >= 0:           # inside the lake, towards the spill
                k = int(r.parent[k])
                path.append(k)
            guard = 0
            while fixed[k] == 0 and r.srcv[k] >= 0 and guard < 100000:   # downstream of the spill
                nxt = int(r.srcv[k])
                path.append(nxt)
                k = nxt
                guard += 1
                if h[k] < level - slope * len(path) * 1.0:
                    break
            path = np.array(path, np.int64)
            seg = np.concatenate([[0.0], np.linalg.norm(np.diff(g.xyz[path], axis=0), axis=1)])
            target = level - slope * np.cumsum(seg)
            depth = np.max(h[path] - target)
            allowed = 1.0 + 2.0 * max(upmax[l], float(np.abs(up[path]).max()))
            if depth > allowed:
                continue
            free_p = fixed[path] == 0
            low = free_p & (h[path] > target)
            h[path[low]] = target[low]
            changed += int(low.sum())
        cut_total += changed
        if changed == 0:
            break
    return h, cut_total


def _pexp(aeff, P):
    ch = -1.0 if P.channel_routing == "dinf" else 50.0
    return np.where(aeff >= P.a_channel, ch, P.p_hill).astype(np.float32)


def evolve(g: core.Graph, h0: np.ndarray, F: Forcing, P: ProcessParams, callback=None, verbose=True) -> State:
    n = g.n
    h = np.array(h0, np.float64, copy=True)
    fixed = F.status.astype(np.uint8)
    free = fixed == 0
    h[~free] = (F.boundary_fn(0.0) if F.boundary_fn is not None else F.target)[~free]
    K = P.K * np.exp(P.rock_amp * F.rock)
    sc = P.sc * (1.0 - P.sc_rock * F.rock)
    if F.strength is not None:
        K = K * np.exp(-F.strength)
        sc = sc * (1.0 + F.strength)
    Dn, Gn, lat, a_crit = P.D, P.G, P.lateral, P.a_crit
    lat_s_min, lat_bank_m = 0.0, np.inf
    uplift0 = F.uplift0 if F.uplift0 is not None else 0.0
    t_total = P.dt * P.steps
    src_water = F.runoff * g.area
    if F.inflow is not None:
        src_water = src_water + F.inflow
    aeff = src_water / P.p_ref
    alluvium = np.zeros(n)
    uplift_sum = np.zeros(n)
    debris = np.zeros(n)
    st = State(h=h)
    t0 = time.time()
    dts = [P.dt] * P.steps + [P.dt * 0.5 ** (k + 1) for k in range(P.settle_steps)]
    t_sim = 0.0
    for step, dt in enumerate(dts):
        if F.boundary_fn is not None:
            h[~free] = F.boundary_fn(min(t_sim / t_total, 1.0))[~free]
        if F.runoff_fn is not None:
            ro, ln_ = F.runoff_fn(h)
            src_water = ro * g.area + (F.inflow if F.inflow is not None else 0.0)
            F.lake_net = ln_
        if F.rock_params is not None:
            rp = F.rock_params(h - uplift_sum - uplift0)
            K, sc, Dn, Gn, lat, a_crit = rp.K, rp.sc, rp.D, rp.G, rp.lat, rp.a_crit
            lat_s_min, lat_bank_m = rp.lat_s_min, rp.lat_bank_m
            if F.strength is not None:
                K = K * np.exp(-F.strength)
                sc = sc * (1.0 + F.strength)
        pexp = _pexp(aeff, P)
        if P.route_before_uplift:
            # the drainage network of the graded (post-erosion) surface carries this step's erosion: rivers keep
            # their course and cut through the uplift increment instead of being dammed by it (antecedence)
            r = core.route(g, h, fixed, pexp)
        # projection (rock uplift) first, so every saved state is post-erosion with graded rivers:
        # pull the large scales of the surface back to the target's
        up = None
        if F.uplift_rate is not None:
            up = np.where(free, F.uplift_rate(min(t_sim / t_total, 1.0)) * dt, 0.0)
            h += up
            uplift_sum += up
        elif P.relax > 0 and step % P.proj_every == 0:
            if F.projector is not None:
                up = P.relax * F.projector(h)
            else:
                e = np.where(free, F.target - h, 0.0)
                up = P.relax * core.lowpass(g, e, P.sigma, passes=P.proj_passes, fixed=fixed)
            up[~free] = 0.0
            h += up
            uplift_sum += up
        if not P.route_before_uplift:
            r = core.route(g, h, fixed, pexp)
        loss = _lake_loss(g, r, F.lake_net) if P.lake_evaporation else None
        Q = core.accumulate(g, r, src_water, loss)
        aeff = np.maximum(Q / P.p_ref, g.area * 1e-3)
        ice_w = None
        if F.glacier_fn is not None:
            # glaciers: ice from where the balance is positive flows down the drainage and is lost where it
            # ablates; where it is warm at its bed it erodes as GlacierClimate.erosion times its flux in water
            bal, warm = F.glacier_fn(h, min(t_sim / t_total, 1.0))
            q_ice = np.zeros(n)
            if np.any(bal > 0):
                q_ice = core.accumulate(g, r, np.maximum(bal, 0.0) * g.area, np.maximum(-bal, 0.0) * g.area)
                q_ice[~free] = 0.0
                if F.glacier_fn.erosion > 0:
                    aeff = aeff + F.glacier_fn.erosion * warm * q_ice / P.p_ref
                ice_w = warm * q_ice / (q_ice + F.glacier_fn.ref)
            st.ice = q_ice
        kq = K * aeff ** P.m
        if np.any(np.asarray(a_crit) > 0):
            kq = kq * (aeff * aeff / (aeff * aeff + np.asarray(a_crit) ** 2))
        src = debris / dt
        if F.sed_inflow is not None:
            src = src + F.sed_inflow
        hb = h.copy()
        qs, dep, exported = core.spl_sed(g, r, h, fixed, kq, aeff, src, Gn, dt, P.sed_iters)
        dh = h - hb
        alluvium = np.maximum(alluvium + dh, 0.0)
        lat_debris = None
        if np.any(np.asarray(lat) > 0):
            lat_n, bank_n = lat, lat_bank_m
            if ice_w is not None:   # a glacier fills its trough and wears every wall back, whatever its height
                lat_n = np.asarray(lat) * (1.0 + F.glacier_fn.lateral * ice_w)
                bank_n = np.where(ice_w > F.glacier_fn.bank_free, np.inf, lat_bank_m)
            lat_debris = core.lateral(g, r, h, fixed, kq, aeff, P.a_channel, lat_n, dt, lat_s_min, bank_n)
        if np.any(np.asarray(Dn) > 0):
            h = core.diffuse(g, h, Dn, fixed, dt)
        if P.sc > 0:
            debris = core.threshold(g, r, h, fixed, sc)
        else:
            debris = np.zeros(n)
        if lat_debris is not None:
            debris = debris + lat_debris
        if F.floor is not None:
            np.maximum(h, np.where(free, F.floor, -np.inf), out=h)
        t_sim += dt
        if F.snapshot_t_frac is not None and st.snapshot is None and t_sim >= F.snapshot_t_frac * t_total - 0.5 * dt:
            rs = core.route(g, h, fixed, _pexp(aeff, P))
            st.snapshot = {"h": core.to_regular(g, h.copy(), fixed, rs, aeff >= P.a_channel),
                           "uplift_sum": uplift_sum.copy(), "t_frac": t_sim / t_total}
        if callback is not None:
            callback(step, h, r, Q)
        if verbose and (step % P.log_every == 0 or step == len(dts) - 1):
            land = free & (r.lake == 0)
            rec = {
                "step": step, "t_myr": t_sim / 1e6, "secs": round(time.time() - t0, 1),
                "mean_land": float(h[free].mean()), "max": float(h.max()),
                "lake_frac": float(r.lake[free].mean()), "sinks": r.sinks,
                "uplift_mm_yr": float(1e3 * uplift_sum[land].mean() / t_sim),
                "ice_frac": float((st.ice[free] > 0).mean()) if st.ice is not None else 0.0,
                "export_km3_myr": float(exported / dt * 1e6 / 1e9),
            }
            st.history.append(rec)
            print(rec, flush=True)
    # samples at the jittered node positions -> values at the regular cell centres (what is saved and what a
    # child level is coupled to)
    pexp = _pexp(aeff, P)
    r = core.route(g, h, fixed, pexp)
    lake_before = r.lake.copy()
    h = core.to_regular(g, h, fixed, r, aeff >= P.a_channel)
    st.breached_cells = 0
    if P.relax > 0 and F.uplift_rate is None:
        # one last coupling step on the regular-centre heights. Each step adds the coupling increment and then
        # erodes, so without it the saved level lags its target by one step's erosion (a uniform ~6 m at L1,
        # more in fast-eroding mountains); the rivers then cut through what that increment dammed
        if F.projector is not None:
            up = P.relax * F.projector(h)
        else:
            up = P.relax * core.lowpass(g, np.where(free, F.target - h, 0.0), P.sigma, passes=P.proj_passes,
                                        fixed=fixed)
        up[~free] = 0.0
        h = h + up
        if F.floor is not None:
            h = np.maximum(h, np.where(free, F.floor, -np.inf))
        uplift_sum += up
        h_pre = h
        h, st.breached_cells = breach_new_pits(g, h, fixed, pexp, lake_before, up)
        alluvium = np.maximum(alluvium + (h - h_pre), 0.0)
    h_pre = h
    h, filled = fill_shallow(g, h, fixed, _pexp(aeff, P), P.fill_depth, P.fill_cells)
    alluvium = alluvium + (h - h_pre)
    st.filled_cells = filled
    r = core.route(g, h, fixed, _pexp(aeff, P))
    st.h = h
    st.routing = r
    st.Q = core.accumulate(g, r, src_water, _lake_loss(g, r, F.lake_net) if P.lake_evaporation else None)
    st.qs = qs
    st.alluvium = alluvium
    st.uplift = uplift_sum / t_sim
    return st
