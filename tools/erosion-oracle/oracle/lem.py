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

RHO_ICE = 910.0
RHO_MANTLE = 3300.0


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
    route_nbrs: int = 8             # 8: water may move to any of the 8 grid neighbours; 4: only across a shared
                                    # edge (core.use_edge_routing). 4 keeps every valley open on the drawn ground
                                    # but breeds axis-aligned networks (2026-12-15, l1-t18e): use corner_cut
    corner_cut: bool = False        # a channel stepping diagonally also cuts the lower of the two cells beside
                                    # that corner down to the step's mid level (corner_incision)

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
    isostasy: dict | None = None        # with uplift_rate: the crust floats. uplift_rate is then the rate at which
                                        # the crust thickens (the rock uplift it gives once erosion balances it);
                                        # the surface rises by (1 - c) of it at once and by c of what erosion
                                        # takes off (c = compensation, rho_crust / rho_mantle), spread over the
                                        # flexural scale flex_m; the ice's load presses its bed down by
                                        # rho_ice / rho_mantle of its thickness (ice: true). Keys: compensation,
                                        # flex_m, ice
    ice_model: object | None = None     # ice.IceModel: ice thickness as a state that flows, slides, erodes and
                                        # carries debris (in place of glacier_fn)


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
    ice_H: np.ndarray | None = None      # ice thickness (m) at the end (Forcing.ice_model)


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


def _edge_table(g: core.Graph) -> np.ndarray:
    """Each node's edge-sharing neighbours (cond > 0), padded with -1: shape (n, 4)."""
    t = getattr(g, "_edge_table", None)
    if t is not None:
        return t
    rows = np.repeat(np.arange(g.n), np.diff(g.off))
    keep = g.cond > 0
    r, nb = rows[keep], g.nbr[keep]
    start = np.zeros(g.n + 1, np.int64)
    np.cumsum(np.bincount(r, minlength=g.n), out=start[1:])
    k = np.arange(r.size) - start[r]
    t = np.full((g.n, 4), -1, np.int32)
    ok = k < 4
    t[r[ok], k[ok]] = nb[ok]
    g._edge_table = t
    return t


def corner_incision(g: core.Graph, r: core.Routing, h: np.ndarray, free: np.ndarray, channel: np.ndarray) -> np.ndarray:
    """The ground is drawn by interpolating the nodes, so a channel that steps diagonally from a to b runs on that
    ground through the corner between them, where the two cells beside it weigh as much as a and b: higher, they
    dam it. The channel's water crosses that corner, so it cuts there too: the lower of the two corner cells comes
    down to the step's mid level (a and b's mean) where it stands higher. Applied to every channel node, every step,
    before diffusion and the threshold slopes shape it. h is lowered in place; returns the volume removed per node
    (m^3), which the rivers carry as sediment."""
    E = _edge_table(g)
    a = np.flatnonzero(channel & free & (r.lake == 0) & (r.srcv >= 0)).astype(np.int64)
    b = r.srcv[a].astype(np.int64)
    ea, eb = E[a], E[b]
    diag = ~np.any(ea == b[:, None], axis=1)
    a, b, ea, eb = a[diag], b[diag], ea[diag], eb[diag]
    m = (ea[:, :, None] == eb[:, None, :]) & (ea[:, :, None] >= 0)
    hit = m.any(axis=2)                                   # which of a's edge neighbours are also b's
    cand = np.where(hit, ea, -1)
    hc = np.where(cand >= 0, h[np.maximum(cand, 0)], np.inf)
    k = np.argmin(hc, axis=1)
    c = cand[np.arange(a.size), k]
    target = 0.5 * (h[a] + h[b])
    ok = (c >= 0) & np.isfinite(hc[np.arange(a.size), k])
    c, target = c[ok], target[ok]
    ok = free[c] & (h[c] > target)
    c, target = c[ok], target[ok]
    removed = np.zeros(g.n)
    if c.size:
        before = h.copy()
        np.minimum.at(h, c, target)
        removed = (before - h) * g.area
    return removed


def _pexp(aeff, P):
    ch = -1.0 if P.channel_routing == "dinf" else 50.0
    return np.where(aeff >= P.a_channel, ch, P.p_hill).astype(np.float32)


def evolve(g: core.Graph, h0: np.ndarray, F: Forcing, P: ProcessParams, callback=None, verbose=True,
           recorder=None) -> State:
    """recorder: optional labrec.Recorder. It only reads the state (copies of the per-process height changes, the
    ice, the lakes) and never changes it: a run with a recorder gives the same heights as one without."""
    n = g.n
    core.use_edge_routing(g, P.route_nbrs == 4)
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
    icem = F.ice_model
    floor_dyn = None if F.floor is None else np.array(F.floor, np.float64, copy=True)
    supra = np.zeros(n)          # debris that fell onto the ice in the last step (m^3)
    t0 = time.time()
    dts = [P.dt] * P.steps + [P.dt * 0.5 ** (k + 1) for k in range(P.settle_steps)]
    t_sim = 0.0
    iso = F.isostasy if F.uplift_rate is not None else None
    if iso is not None:
        iso_c = float(iso.get("compensation", 0.82))
        iso_flex = float(iso.get("flex_m", 25000.0))
        iso_ice = bool(iso.get("ice", True)) and F.ice_model is not None
        denud = np.zeros(n)            # net material removed in the last step (m), erosion less deposition
        load_ice = np.zeros(n)         # the ice load the bed has already sunk under (m of ice)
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
            if iso is not None:
                # the buoyant part of the thickening at once; the rebound under what erosion took off, spread by
                # the plate's stiffness; the bed sinking under the ice that came, rising where it went
                resp = iso_c * denud
                if iso_ice:
                    H_now = F.ice_model.H
                    resp = resp - (RHO_ICE / RHO_MANTLE) * (H_now - load_ice)
                    load_ice = H_now.copy()
                up = np.where(free, (1.0 - iso_c) * up + core.lowpass(g, np.where(free, resp, 0.0), iso_flex,
                                                                      fixed=fixed), 0.0)
            h += up
            uplift_sum += up
            if iso is not None:
                h_up = h.copy()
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
        ice = None
        if icem is not None:
            # ice over this step's bed: its precipitation is held as ice, its melt runs off where it melts
            ice = icem.advance(h, t_sim / t_total, min((t_sim + dt) / t_total, 1.0), dt,
                               erodibility=np.broadcast_to(K / P.K, (n,)), supraglacial=supra, soft=alluvium)
            st.ice = ice.qnode
            st.ice_H = ice.H
            Q = core.accumulate(g, r, src_water * (1.0 - ice.cover) + ice.melt, loss)
        else:
            Q = core.accumulate(g, r, src_water, loss)
        aeff = np.maximum(Q / P.p_ref, g.area * 1e-3)
        rec = {} if recorder is not None else None
        if rec is not None:
            rec["aeff_water"] = aeff.copy()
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
            if rec is not None:
                rec.update(ice_balance=bal, ice_warm=warm, ice_flux=q_ice)
        kq = K * aeff ** P.m
        if np.any(np.asarray(a_crit) > 0):
            kq = kq * (aeff * aeff / (aeff * aeff + np.asarray(a_crit) ** 2))
        if ice is not None:
            # rivers under the ice cut little; the meltwater carries the outwash the ice brought to its tongue
            kq = kq * (1.0 - ice.cover * (1.0 - icem.P.subglacial_fluvial))
            if rec is not None:
                rec.update(ice_flux=ice.qnode, ice_warm=ice.warm, ice_balance=ice.balance, ice_H=ice.H,
                           ice_cover=ice.cover, ice_ub=ice.ub)
        src = debris / dt
        if ice is not None:
            src = src + ice.outwash
        if F.sed_inflow is not None:
            src = src + F.sed_inflow
        hb = h.copy()
        qs, dep, exported = core.spl_sed(g, r, h, fixed, kq, aeff, src, Gn, dt, P.sed_iters)
        dh = h - hb
        caught = None
        if ice is not None:
            # sediment the rivers bring to the ice is taken up by it and carried to its margin, not left under it
            # (where the ice holds the walls up, a deposit there would never be taken away)
            caught = np.where(ice.cover > 0.5, np.maximum(dh, 0.0), 0.0)
            h -= caught
            dh = dh - caught
        alluvium = np.maximum(alluvium + dh, 0.0)
        if rec is not None:
            rec.update(dh_spl=dh.copy(), aeff=aeff.copy(), m=P.m)
        lat_debris = None
        corner_debris = None
        if P.corner_cut:
            corner_debris = corner_incision(g, r, h, free, aeff >= P.a_channel)
            alluvium = np.maximum(alluvium - corner_debris / g.area, 0.0)
            if rec is not None:
                rec["dh_corner"] = -corner_debris / g.area
        if np.any(np.asarray(lat) > 0):
            lat_n, bank_n = lat, lat_bank_m
            if ice_w is not None:   # a glacier fills its trough and wears every wall back, whatever its height
                lat_n = np.asarray(lat) * (1.0 + F.glacier_fn.lateral * ice_w)
                bank_n = np.where(ice_w > F.glacier_fn.bank_free, np.inf, lat_bank_m)
            if ice is not None:
                lat_n = np.asarray(lat_n) * (1.0 - ice.cover)
            lat_debris = core.lateral(g, r, h, fixed, kq, aeff, P.a_channel, lat_n, dt, lat_s_min, bank_n)
            if rec is not None:
                rec["dh_lateral"] = -lat_debris / g.area
        if np.any(np.asarray(Dn) > 0):
            if rec is not None:
                h_d = h.copy()
            h = core.diffuse(g, h, Dn if ice is None else np.asarray(Dn) * (1.0 - ice.cover), fixed, dt)
            if rec is not None:
                rec["dh_diffusion"] = h - h_d
        if ice is not None:
            # the ice's own work: the bed it scoured away and the till and moraines it left
            h -= ice.erosion
            h += ice.till
            alluvium = np.maximum(alluvium - ice.erosion, 0.0) + ice.till
            if floor_dyn is not None:     # ice may dig below the floor the rivers keep (rock basins, fjords)
                dug = ice.erosion > 0
                floor_dyn[dug] = np.minimum(floor_dyn[dug], h[dug])
            if rec is not None:
                rec.update(dh_glacial=-ice.erosion, dh_till=ice.till)
        if P.sc > 0:
            # ice buttresses the walls it covers, a little: they stand steeper under it, and fail where it has gone
            # (paraglacial); walls steeper still shed their ice and fail onto it (headwalls, the buzzsaw)
            sc_eff = sc if ice is None else np.where(ice.cover > 0.5, icem.P.wall_support * np.asarray(sc), sc)
            debris = core.threshold(g, r, h, fixed, sc_eff)
            if rec is not None:
                rec["dh_threshold"] = -debris / g.area
        else:
            debris = np.zeros(n)
        if lat_debris is not None:
            debris = debris + lat_debris
        if corner_debris is not None:
            debris = debris + corner_debris
        if ice is not None:
            # what falls onto the ice rides on it (lateral and medial moraines); the rest goes to the rivers
            on_ice = ice.H >= icem.P.cover_m
            supra = np.where(on_ice, debris, 0.0) + caught * g.area
            debris = np.where(on_ice, 0.0, debris)
        if floor_dyn is not None:
            np.maximum(h, np.where(free, floor_dyn, -np.inf), out=h)
        if iso is not None:
            denud = np.where(free, h_up - h, 0.0)
        if rec is not None:
            rec.update(h=h, lake=r.lake, Q=Q, free=free, uplift=up)
            recorder.step(step, t_sim, dt, t_total, rec)
        t_sim += dt
        if F.snapshot_t_frac is not None and st.snapshot is None and t_sim >= F.snapshot_t_frac * t_total - 0.5 * dt:
            rs = core.route(g, h, fixed, _pexp(aeff, P))
            st.snapshot = {"h": core.to_regular(g, h.copy(), fixed, rs, aeff >= P.a_channel),
                           "uplift_sum": uplift_sum.copy(), "t_frac": t_sim / t_total}
            if icem is not None:
                st.snapshot["ice_H"] = icem.H.copy()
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
        if floor_dyn is not None:
            h = np.maximum(h, np.where(free, floor_dyn, -np.inf))
        uplift_sum += up
        h_pre = h
        h, st.breached_cells = breach_new_pits(g, h, fixed, pexp, lake_before, up)
        alluvium = np.maximum(alluvium + (h - h_pre), 0.0)
    h_pre = h
    if recorder is not None:
        recorder.prefill(h_pre)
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
