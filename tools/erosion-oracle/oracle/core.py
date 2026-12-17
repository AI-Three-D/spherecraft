"""ctypes bindings for native/lemcore.c and the Graph container every process works on."""
from __future__ import annotations

import ctypes as C
import os
import subprocess
from dataclasses import dataclass

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
_NATIVE = os.path.join(os.path.dirname(_HERE), "native")
_LIBNAME = "liblemcore.dylib" if os.uname().sysname == "Darwin" else "liblemcore.so"


def _load():
    path = os.path.join(_NATIVE, _LIBNAME)
    src = os.path.join(_NATIVE, "lemcore.c")
    if not os.path.exists(path) or os.path.getmtime(path) < os.path.getmtime(src):
        subprocess.check_call([os.path.join(_NATIVE, "build.sh")])
    return C.CDLL(path)


_lib = _load()

_i32p = np.ctypeslib.ndpointer(np.int32, flags="C_CONTIGUOUS")
_i64p = np.ctypeslib.ndpointer(np.int64, flags="C_CONTIGUOUS")
_f32p = np.ctypeslib.ndpointer(np.float32, flags="C_CONTIGUOUS")
_f64p = np.ctypeslib.ndpointer(np.float64, flags="C_CONTIGUOUS")
_u8p = np.ctypeslib.ndpointer(np.uint8, flags="C_CONTIGUOUS")
_vp = C.c_void_p

_lib.lem_flood.restype = C.c_int32
_lib.lem_flood.argtypes = [C.c_int32, _i64p, _i32p, _f64p, _u8p, _f64p, _i32p, _i32p, _i32p]
_lib.lem_receivers.restype = None
_lib.lem_receivers.argtypes = [C.c_int32, _i64p, _i32p, _f32p, _f32p, _vp, _vp, _f64p, _f64p, _i32p, _i32p,
                               _u8p, _f32p, C.c_double, _f32p, _i32p, _u8p]
_lib.lem_propagate.restype = None
_lib.lem_propagate.argtypes = [C.c_int32, _i32p, _i32p, _i32p, C.c_int32, _i32p]
_lib.lem_accumulate.restype = None
_lib.lem_accumulate.argtypes = [C.c_int32, _i32p, _i64p, _i32p, _f32p, _f64p, _vp, _f64p]
_lib.lem_lakes.restype = C.c_int32
_lib.lem_lakes.argtypes = [C.c_int32, _i32p, _i32p, _u8p, _i32p, _i32p]
_lib.lem_spl_sed.restype = None
_lib.lem_spl_sed.argtypes = [C.c_int32, _i32p, _i64p, _i32p, _f32p, _f32p, _f64p, _u8p, _u8p, _i32p, C.c_int32,
                             _f64p, _f64p,
                             _f64p, _vp, _f64p, C.c_double, C.c_int32, _f64p, _f64p, _f64p,
                             C.POINTER(C.c_double)]
_lib.lem_threshold.restype = None
_lib.lem_threshold.argtypes = [C.c_int32, _i32p, _i32p, _i64p, _i32p, _f32p, _vp, _vp, _f64p, _u8p, _u8p, _f64p,
                               _f64p, _f64p]
_lib.lem_helmholtz.restype = C.c_int32
_lib.lem_helmholtz.argtypes = [C.c_int32, _i64p, _i32p, _f32p, _f64p, _f64p, _u8p, C.c_double, _f64p, _f64p,
                               C.c_int32, C.c_double]
_lib.lem_noise3.restype = None
_lib.lem_noise3.argtypes = [C.c_int32, _f64p, C.c_double, C.c_int32, C.c_double, C.c_uint32, _f64p]
_lib.lem_num_threads.restype = C.c_int32
_lib.lem_ice_step.restype = C.c_int32
_lib.lem_ice_step.argtypes = [C.c_int32, _i64p, _i32p, _f32p, _f32p, _f32p, _f32p, _f64p, _f64p, _f64p, _f64p,
                              _f64p, _f64p, _u8p, _f64p, C.c_double, C.c_int32, C.c_double, C.c_int32, C.c_double,
                              C.c_int32, C.c_double, _f64p, _vp, _f64p, _f64p]
_lib.lem_ice_plastic.restype = None
_lib.lem_ice_plastic.argtypes = [C.c_int32, _i64p, _i32p, _f32p, _f64p, _f64p, _u8p, _u8p, _vp, _f64p]
_lib.lem_ice_balance.restype = None
_lib.lem_ice_balance.argtypes = [C.c_int32, C.c_int32, _i64p, _i32p, _f32p, _f64p, _i32p, _f64p, _f64p, C.c_double,
                                 _f64p, _f64p, _f32p]
_lib.lem_dilate.restype = None
_lib.lem_dilate.argtypes = [C.c_int32, _i64p, _i32p, _u8p, C.c_int32, _u8p]
_lib.lem_ice_debris.restype = None
_lib.lem_ice_debris.argtypes = [C.c_int32, C.c_int32, _i64p, _i32p, _f32p, _f64p, _vp, _i32p, _u8p, _f64p, _f64p,
                                _f64p, C.POINTER(C.c_double)]


def num_threads() -> int:
    return int(_lib.lem_num_threads())


def _ptr(a):
    return None if a is None else a.ctypes.data_as(C.c_void_p)


@dataclass
class Graph:
    """A cell graph with metric information.

    off, nbr   CSR adjacency (int64, int32). Neighbour lists hold the 8 grid neighbours.
    dist       great-circle distance between cell centres (m), float32 per slot
    clen       flow-contour length per slot (m), float32 (cardinal ~ 0.5 cell, diagonal ~ 0.354 cell)
    cond       diffusion conductance per slot: shared edge length / distance on cardinal slots, 0 on diagonals
    area       cell area (m^2)
    xyz        cell-centre position on the sphere of radius R (m), shape (n, 3)
    """
    off: np.ndarray
    nbr: np.ndarray
    dist: np.ndarray
    clen: np.ndarray
    cond: np.ndarray
    area: np.ndarray
    xyz: np.ndarray
    ex: np.ndarray | None = None   # neighbour offset in the node's tangent plane (m), rows sorted by angle
    ey: np.ndarray | None = None
    rdist: np.ndarray | None = None  # optional separate routing metric (flow directions only)
    rex: np.ndarray | None = None
    rey: np.ndarray | None = None
    jx: np.ndarray | None = None     # node jitter in its tangent frame (m): processes run at xyz + jitter
    jy: np.ndarray | None = None

    @property
    def n(self) -> int:
        return int(self.area.shape[0])

    def spacing(self) -> np.ndarray:
        return np.sqrt(self.area)


@dataclass
class Routing:
    hf: np.ndarray       # filled surface (lake level where above h)
    stack: np.ndarray    # pop order: receivers before donors
    order: np.ndarray
    parent: np.ndarray
    wgt: np.ndarray      # receiver weights per slot
    srcv: np.ndarray     # dominant receiver
    lake: np.ndarray     # 1 where the node lies under a filled depression
    sinks: int


@dataclass
class EdgeRouting:
    """The graph's edge-sharing slots (cond > 0) as their own CSR, for routing water only across shared edges."""
    off: np.ndarray
    nbr: np.ndarray
    slot: np.ndarray     # slot in the full graph of each edge slot
    dist: np.ndarray
    clen: np.ndarray
    ex: np.ndarray | None
    ey: np.ndarray | None


def use_edge_routing(g: Graph, on: bool = True) -> None:
    """Route water only between cells that share an edge (route_nbrs = 4).

    The ground the game draws interpolates the cells: two cells that touch only at a corner are joined through the
    two cells beside that corner, so a channel that steps diagonally past two higher corner cells is dammed there
    (a saddle near the four cells' mean). Routed across edges, a channel heading diagonally splits between the two
    corner cells (D-infinity over the four edge facets) and cuts both, and every valley the run makes stays open
    on the drawn ground. Rows keep their angle order, so the facets are the quadrants between edge neighbours.
    All other processes keep the full graph; the routing's weights are handed back in its slots."""
    if not on:
        g.edge_routing = None
        return
    if getattr(g, "edge_routing", None) is not None:
        return
    keep = g.cond > 0
    rows = np.repeat(np.arange(g.n), np.diff(g.off))
    cnt = np.bincount(rows[keep], minlength=g.n)
    off = np.zeros(g.n + 1, np.int64)
    np.cumsum(cnt, out=off[1:])
    slot = np.flatnonzero(keep).astype(np.int64)
    rd = g.dist if g.rdist is None else g.rdist
    rx, ry = (g.ex, g.ey) if g.rex is None else (g.rex, g.rey)
    sub = lambda a: None if a is None else np.ascontiguousarray(a[slot])
    g.edge_routing = EdgeRouting(off, np.ascontiguousarray(g.nbr[slot]), slot, np.ascontiguousarray(rd[slot]),
                                 np.ascontiguousarray(g.clen[slot]), sub(rx), sub(ry))


def route(g: Graph, h: np.ndarray, status: np.ndarray, pexp: np.ndarray, lake_eps: float = 1e-6) -> Routing:
    n = g.n
    hf = np.empty(n, np.float64)
    stack = np.empty(n, np.int32)
    order = np.empty(n, np.int32)
    parent = np.empty(n, np.int32)
    srcv = np.empty(n, np.int32)
    lake = np.empty(n, np.uint8)
    e = getattr(g, "edge_routing", None)
    if e is not None:
        sinks = _lib.lem_flood(n, e.off, e.nbr, h, status, hf, stack, order, parent)
        we = np.empty(e.nbr.shape[0], np.float32)
        _lib.lem_receivers(n, e.off, e.nbr, e.dist, e.clen, _ptr(e.ex), _ptr(e.ey), h, hf, order, parent, status,
                           np.ascontiguousarray(pexp, np.float32), float(lake_eps), we, srcv, lake)
        wgt = np.zeros(g.nbr.shape[0], np.float32)
        wgt[e.slot] = we
        return Routing(hf, stack, order, parent, wgt, srcv, lake, int(sinks))
    sinks = _lib.lem_flood(n, g.off, g.nbr, h, status, hf, stack, order, parent)
    wgt = np.empty(g.nbr.shape[0], np.float32)
    rd = g.dist if g.rdist is None else g.rdist
    rx, ry = (g.ex, g.ey) if g.rex is None else (g.rex, g.rey)
    _lib.lem_receivers(n, g.off, g.nbr, rd, g.clen, _ptr(rx), _ptr(ry), h, hf, order, parent, status,
                       np.ascontiguousarray(pexp, np.float32), float(lake_eps), wgt, srcv, lake)
    return Routing(hf, stack, order, parent, wgt, srcv, lake, int(sinks))


def propagate(r: Routing, init: np.ndarray, none: int = -1) -> np.ndarray:
    """Copy labels downstream: nodes with init >= 0 keep it, others take their receiver's label."""
    out = np.empty(r.stack.shape[0], np.int32)
    _lib.lem_propagate(r.stack.shape[0], r.stack, r.srcv, np.ascontiguousarray(init, np.int32), int(none), out)
    return out


def accumulate(g: Graph, r: Routing, src: np.ndarray, loss: np.ndarray | None = None) -> np.ndarray:
    out = np.empty(g.n, np.float64)
    src = np.ascontiguousarray(src, np.float64)
    if loss is not None:
        loss = np.ascontiguousarray(loss, np.float64)
    _lib.lem_accumulate(g.n, r.stack, g.off, g.nbr, r.wgt, src, _ptr(loss), out)
    return out


def lakes(g: Graph, r: Routing):
    label = np.empty(g.n, np.int32)
    root = np.empty(g.n, np.int32)
    nl = _lib.lem_lakes(g.n, r.stack, r.parent, r.lake, label, root)
    return label, root[:nl].copy()


def spl_sed(g: Graph, r: Routing, h: np.ndarray, status: np.ndarray, kq: np.ndarray, aeff: np.ndarray,
            src: np.ndarray | None, G: "float | np.ndarray", dt: float, iters: int = 3):
    """Implicit stream power + deposition (G a number or one per node). Modifies h in place. Returns (qs_out, dep,
    exported_volume)."""
    n = g.n
    qs = np.empty(n, np.float64)
    dep = np.empty(n, np.float64)
    exp = C.c_double(0.0)
    if src is not None:
        src = np.ascontiguousarray(src, np.float64)
    label, roots = lakes(g, r)
    _lib.lem_spl_sed(n, r.stack, g.off, g.nbr, r.wgt, g.dist, r.hf, status, r.lake, label, len(roots),
                     np.ascontiguousarray(kq, np.float64), g.area, np.ascontiguousarray(aeff, np.float64),
                     _ptr(src), np.ascontiguousarray(np.broadcast_to(np.asarray(G, np.float64), (n,))), float(dt),
                     int(iters), h, qs, dep, C.byref(exp))
    return qs, dep, exp.value


def _edges(g: Graph):
    """(source, target, distance) of every adjacency slot, cached on the graph."""
    e = getattr(g, "_edge_cache", None)
    if e is None:
        e = (np.repeat(np.arange(g.n, dtype=np.int32), np.diff(g.off)), g.nbr, g.dist.astype(np.float64))
        g._edge_cache = e
    return e


def lateral(g: Graph, r: Routing, h: np.ndarray, status: np.ndarray, kq: np.ndarray, aeff: np.ndarray,
            a_channel: float, lat, dt: float, s_min: float = 0.0, bank_m=np.inf) -> np.ndarray:
    """Lateral erosion of river banks (after Langston & Tucker 2018): beside a channel node i, a higher neighbour j
    that is not the river's own course (its receiver, or an upstream channel cell bringing at least 30 % of i's
    flow) loses the fraction lat_i E_i dt / dist_ij of its height above i, E_i = kq_i max(S_i, s_min) the river's
    incision capacity: the bank retreats lat E horizontally, whatever the cell size. With s_min > 0 a gentle river
    still swings into its banks (it migrates whatever its slope), so where it cuts down slowly its floor widens
    (V, then U, then a broad bowl) while a fast-cutting one keeps a V. A bank H above the river retreats
    bank_m / (bank_m + H) as fast: the river has to carry away what falls from a high wall (bank_m per node, or
    one value; infinite: no damping). A bank beside several
    channel cells takes the largest. Lowers h in place; returns the removed volume per node (m^3), for the rivers
    to carry."""
    i, j, d = _edges(g)
    n = g.n
    rcv = r.srcv
    to_rcv = j == rcv[i]
    S = np.zeros(n)
    S[i[to_rcv]] = np.maximum(h[i[to_rcv]] - h[j[to_rcv]], 0.0) / d[to_rcv]
    lake = r.lake.astype(bool)
    ch = (aeff >= a_channel) & (status == 0) & ~lake & (S > 0)
    m = ch[i] & ~to_rcv & (status[j] == 0) & ~lake[j] & (h[j] > h[i])
    m &= ~((rcv[j] == i) & (aeff[j] >= 0.3 * aeff[i]))
    ii, jj, dd = i[m], j[m], d[m]
    la = np.broadcast_to(np.asarray(lat, np.float64), (n,))
    H = h[jj] - h[ii]
    bm = np.broadcast_to(np.asarray(bank_m, np.float64), (n,))[ii]
    fin = np.isfinite(bm)
    damp = np.ones(ii.shape[0])
    damp[fin] = bm[fin] / (bm[fin] + H[fin])
    frac = np.minimum(la[ii] * kq[ii] * np.maximum(S[ii], s_min) * dt / dd * damp, 0.5)
    drop = np.zeros(n)
    np.maximum.at(drop, jj, H * frac)
    h -= drop
    return drop * g.area


def threshold(g: Graph, r: Routing, h: np.ndarray, status: np.ndarray, sc: np.ndarray) -> np.ndarray:
    removed = np.empty(g.n, np.float64)
    _lib.lem_threshold(g.n, r.stack, r.order, g.off, g.nbr, g.dist, _ptr(g.ex), _ptr(g.ey),
                       np.ascontiguousarray(sc, np.float64),
                       status, r.lake, g.area, h, removed)
    return removed


def helmholtz(g: Graph, f: np.ndarray, kn: np.ndarray | float, fixed: np.ndarray | None, tau: float,
              maxit: int = 500, tol: float = 1e-8) -> np.ndarray:
    n = g.n
    if np.isscalar(kn):
        kn = np.full(n, float(kn))
    if fixed is None:
        fixed = np.zeros(n, np.uint8)
    x = np.empty(n, np.float64)
    _lib.lem_helmholtz(n, g.off, g.nbr, g.cond, g.area, np.ascontiguousarray(kn, np.float64),
                       np.ascontiguousarray(fixed, np.uint8), float(tau),
                       np.ascontiguousarray(f, np.float64), x, int(maxit), float(tol))
    return x


def diffuse(g: Graph, h: np.ndarray, D: np.ndarray | float, fixed: np.ndarray, dt: float) -> np.ndarray:
    """One implicit linear-diffusion step (D in m^2/yr)."""
    return helmholtz(g, h, D, fixed, dt, maxit=400, tol=1e-9)


def lowpass(g: Graph, f: np.ndarray, sigma: float, passes: int = 2, fixed: np.ndarray | None = None) -> np.ndarray:
    """Smooth f at length scale sigma (m): `passes` screened-Poisson filters with total variance ~ sigma^2."""
    tau = sigma * sigma / (2.0 * passes)
    x = np.ascontiguousarray(f, np.float64)
    for _ in range(passes):
        x = helmholtz(g, x, 1.0, fixed, tau, maxit=800, tol=1e-9)
    return x


def noise3(xyz: np.ndarray, wavelength: float, octaves: int = 4, gain: float = 0.5, seed: int = 1) -> np.ndarray:
    """World-anchored fractal gradient noise at positions xyz (m). wavelength (m) of the first octave."""
    xyz = np.ascontiguousarray(xyz, np.float64).reshape(-1, 3)
    out = np.empty(xyz.shape[0], np.float64)
    _lib.lem_noise3(xyz.shape[0], xyz, 1.0 / float(wavelength), int(octaves), float(gain), int(seed) & 0xFFFFFFFF,
                    out)
    return out


def to_regular(g: Graph, h: np.ndarray, fixed: np.ndarray | None = None, r: "Routing | None" = None,
               channel: np.ndarray | None = None) -> np.ndarray:
    """Heights at the jittered node positions -> heights at the regular cell centres, to first order:
    h_reg = h - grad h . jitter.
      hillslopes  gradient fitted (least squares) to the neighbours in the jittered geometry; exact on planes
      channels    (channel mask, with routing r) only the slope along the node's own flow direction, so the
                  river keeps passing through the node and its profile stays downhill (h_i' - h_j' = S dx)
      lakes, fixed nodes   unchanged"""
    if g.jx is None:
        return h
    deg = np.diff(g.off)
    src = np.repeat(np.arange(g.n), deg)
    ex = g.ex.astype(np.float64)
    ey = g.ey.astype(np.float64)
    dh = h[g.nbr] - h[src]
    sxx = np.bincount(src, ex * ex, g.n)
    sxy = np.bincount(src, ex * ey, g.n)
    syy = np.bincount(src, ey * ey, g.n)
    bx = np.bincount(src, ex * dh, g.n)
    by = np.bincount(src, ey * dh, g.n)
    det = sxx * syy - sxy * sxy
    ok = det > 1e-12 * (sxx + syy) ** 2
    gx = np.where(ok, (syy * bx - sxy * by) / np.where(ok, det, 1.0), 0.0)
    gy = np.where(ok, (sxx * by - sxy * bx) / np.where(ok, det, 1.0), 0.0)
    corr = gx * g.jx + gy * g.jy
    if r is not None and channel is not None:
        rcv = r.srcv
        ch = channel & (rcv >= 0) & (r.lake == 0)
        idx = np.nonzero(ch)[0]
        # the slot of each channel node's receiver in its row
        slot = np.full(idx.size, -1, np.int64)
        for k in range(int(deg.max()) if deg.size else 0):
            s_k = g.off[idx] + k
            valid = (k < deg[idx]) & (slot < 0)
            hit = valid & (g.nbr[np.minimum(s_k, g.nbr.size - 1)] == rcv[idx])
            slot[hit] = s_k[hit]
        good = slot >= 0
        idx, slot = idx[good], slot[good]
        ux, uy = ex[slot], ey[slot]
        d = np.hypot(ux, uy)
        S = (h[idx] - h[rcv[idx]]) / d                   # downhill slope along the flow
        corr[idx] = -S * (ux * g.jx[idx] + uy * g.jy[idx]) / d
    if r is not None:
        corr[r.lake == 1] = 0.0
    out = h - corr
    if fixed is not None:
        out = np.where(fixed != 0, h, out)
    return out


@dataclass
class IceStep:
    H: np.ndarray        # ice thickness after the step (m)
    grad: np.ndarray     # ice-surface slope magnitude at the nodes
    qslot: np.ndarray    # ice flux out of each node along each adjacency slot (m^3/yr)
    qnode: np.ndarray    # ice flux leaving each node (m^3/yr)
    cg_iters: int
    passes: int
    change: float        # last Picard change (m)
    clipped: float       # volume set to zero (m^3)
    calved: float        # flux into fixed nodes (m^3/yr)
    active: int


def ice_step(g: Graph, b: np.ndarray, H: np.ndarray, M: np.ndarray, fd: np.ndarray, fs: np.ndarray,
             fixed: np.ndarray, Hfix: np.ndarray | None, dt: float, picard: int = 4, picard_tol: float = 0.5,
             maxit: int = 5000, tol: float = 1e-8, newton: bool = True, relax: float = 0.5) -> IceStep:
    """One implicit shallow-ice step (native lem_ice_step). b bed (m), H thickness (m), M balance (m ice/yr),
    fd deformation and fs sliding coefficients per node (Pa^-3 s^-1, Pa^-3 m^2 s^-1), fixed nodes hold Hfix."""
    n = g.n
    Hn = np.ascontiguousarray(H, np.float64).copy()
    gm = np.empty(n, np.float64)
    qs = np.empty(g.nbr.shape[0], np.float32)
    qn = np.empty(n, np.float64)
    stats = np.zeros(5, np.float64)
    hf = np.zeros(n) if Hfix is None else np.ascontiguousarray(Hfix, np.float64)
    it = _lib.lem_ice_step(n, g.off, g.nbr, g.cond, g.dist, g.ex, g.ey, g.area, np.ascontiguousarray(b, np.float64),
                           Hn, np.ascontiguousarray(M, np.float64), np.ascontiguousarray(fd, np.float64),
                           np.ascontiguousarray(fs, np.float64), np.ascontiguousarray(fixed, np.uint8), hf,
                           float(dt), int(picard), float(picard_tol), int(maxit), float(tol), int(bool(newton)),
                           float(relax), gm, _ptr(qs), qn, stats)
    return IceStep(Hn, gm, qs, qn, int(it), int(stats[0]), float(stats[1]), float(stats[2]), float(stats[3]),
                   int(stats[4]))


def ice_debris(g: Graph, s: np.ndarray, qslot: np.ndarray, acc: np.ndarray, fixed: np.ndarray, src: np.ndarray,
               nodes: np.ndarray | None = None, inflow: np.ndarray | None = None):
    """Debris (m^3/yr) carried by the ice and dropped where it melts (native lem_ice_debris). s: ice surface;
    nodes: the nodes to process (default all). Returns (deposit m^3/yr per node, volume lost to fixed nodes)."""
    n = g.n
    idx = np.arange(n) if nodes is None else np.asarray(nodes)
    order = idx[np.argsort(-s[idx], kind="stable")].astype(np.int32)
    carry = np.empty(n, np.float64)
    dep = np.empty(n, np.float64)
    lost = C.c_double(0.0)
    inflow = None if inflow is None else np.ascontiguousarray(inflow, np.float64)
    _lib.lem_ice_debris(n, order.size, g.off, g.nbr, np.ascontiguousarray(qslot, np.float32),
                        np.ascontiguousarray(acc, np.float64), _ptr(inflow), order,
                        np.ascontiguousarray(fixed, np.uint8),
                        np.ascontiguousarray(src, np.float64), carry, dep, C.byref(lost))
    return dep, lost.value


def flood(g: Graph, h: np.ndarray, status: np.ndarray):
    """Priority flood from the fixed nodes (native lem_flood): (filled surface, flood parent). The parent chain of a
    node inside a depression leads out over the depression's spill point."""
    n = g.n
    hf = np.empty(n, np.float64)
    stack = np.empty(n, np.int32)
    order = np.empty(n, np.int32)
    parent = np.empty(n, np.int32)
    _lib.lem_flood(n, g.off, g.nbr, np.ascontiguousarray(h, np.float64), np.ascontiguousarray(status, np.uint8), hf,
                   stack, order, parent)
    return hf, parent


def ice_plastic(g: Graph, b: np.ndarray, tau: np.ndarray, ext: np.ndarray, fixed: np.ndarray,
                sfix: np.ndarray | None = None) -> np.ndarray:
    """Plastic ice surface over the extent ext (native lem_ice_plastic): s with (s - b)|grad s| = tau/(rho g) inside,
    s = b outside (sfix on fixed nodes where given)."""
    s = np.empty(g.n, np.float64)
    _lib.lem_ice_plastic(g.n, g.off, g.nbr, g.dist, np.ascontiguousarray(b, np.float64),
                         np.ascontiguousarray(tau, np.float64), np.ascontiguousarray(ext, np.uint8),
                         np.ascontiguousarray(fixed, np.uint8),
                         None if sfix is None else np.ascontiguousarray(sfix, np.float64).ctypes.data_as(C.c_void_p),
                         s)
    return s


def ice_balance(g: Graph, s: np.ndarray, nodes: np.ndarray, src: np.ndarray, loss: np.ndarray, p: float = 1.1):
    """Balance flux down the ice surface (native lem_ice_balance) over `nodes` (any order; sorted here by descending
    s). Returns (in, out, qslot, order): inflow and outflow per node (m^3/yr), flux per slot, the processing order."""
    n = g.n
    nodes = np.asarray(nodes)
    order = nodes[np.argsort(-s[nodes], kind="stable")].astype(np.int32)
    i_in = np.empty(n, np.float64)
    i_out = np.empty(n, np.float64)
    qs = np.empty(g.nbr.shape[0], np.float32)
    _lib.lem_ice_balance(n, order.size, g.off, g.nbr, g.dist, np.ascontiguousarray(s, np.float64), order,
                         np.ascontiguousarray(src, np.float64), np.ascontiguousarray(loss, np.float64), float(p),
                         i_in, i_out, qs)
    return i_in, i_out, qs, order


def dilate(g: Graph, mask: np.ndarray, rings: int) -> np.ndarray:
    """mask grown by `rings` neighbour rings (native lem_dilate)."""
    out = np.empty(g.n, np.uint8)
    _lib.lem_dilate(g.n, g.off, g.nbr, np.ascontiguousarray(mask, np.uint8), int(rings), out)
    return out.astype(bool)
