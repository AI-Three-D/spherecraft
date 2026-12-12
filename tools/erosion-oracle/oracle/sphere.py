"""Cube-sphere geometry matching the game (core/world/shaders/webgpu/advancedTerrainCompute.wgsl.js getSpherePoint).

Face grid convention (same as tools/planet-solve/sample.mjs): N cells per face edge, cell (i, j) has its centre at
u = (i + 0.5) / N, v = (j + 0.5) / N, x = 2u - 1, y = 2v - 1, and is stored at index face * N * N + j * N + i.
Directions are normalize(cubePos(face, x, y)) with the gnomonic face mapping below. Positions in metres are
direction * radius. The mapping extends beyond |x|, |y| > 1, which lets planar tiles carry halos across face edges.
"""
from __future__ import annotations

import numpy as np

from .core import Graph

OFFSETS = [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, 1), (1, -1), (-1, -1)]
CARDINAL = [True, True, True, True, False, False, False, False]


def cube_pos(face, x, y):
    """Unnormalised cube position for face(s) and face coordinates x, y in [-1, 1] (extendable)."""
    face = np.asarray(face)
    x = np.asarray(x, np.float64)
    y = np.asarray(y, np.float64)
    shape = np.broadcast(face, x, y).shape
    face = np.broadcast_to(face, shape)
    x = np.broadcast_to(x, shape)
    y = np.broadcast_to(y, shape)
    one = np.ones(shape)
    p = np.empty(shape + (3,))
    for f, (a, b, c) in enumerate([
        (one, y, -x), (-one, y, x), (x, one, -y), (x, -one, y), (x, y, one), (-x, y, -one)
    ]):
        m = face == f
        if np.any(m):
            p[m, 0] = a[m]
            p[m, 1] = b[m]
            p[m, 2] = c[m]
    return p


def direction(face, x, y):
    p = cube_pos(face, x, y)
    return p / np.linalg.norm(p, axis=-1, keepdims=True)


def dir_to_face_xy(d):
    """Inverse mapping: directions (..., 3) -> face, x, y with x, y in [-1, 1]."""
    d = np.asarray(d, np.float64)
    ax = np.abs(d)
    face = np.empty(d.shape[:-1], np.int32)
    x = np.empty(d.shape[:-1])
    y = np.empty(d.shape[:-1])
    mx = (ax[..., 0] >= ax[..., 1]) & (ax[..., 0] >= ax[..., 2])
    my = ~mx & (ax[..., 1] >= ax[..., 2])
    mz = ~mx & ~my
    # face 0: (1, y, -x)   face 1: (-1, y, x)
    m = mx & (d[..., 0] > 0)
    p = d[m] / d[m][:, :1]
    face[m], x[m], y[m] = 0, -p[:, 2], p[:, 1]
    m = mx & (d[..., 0] <= 0)
    p = d[m] / -d[m][:, :1]
    face[m], x[m], y[m] = 1, p[:, 2], p[:, 1]
    # face 2: (x, 1, -y)   face 3: (x, -1, y)
    m = my & (d[..., 1] > 0)
    p = d[m] / d[m][:, 1:2]
    face[m], x[m], y[m] = 2, p[:, 0], -p[:, 2]
    m = my & (d[..., 1] <= 0)
    p = d[m] / -d[m][:, 1:2]
    face[m], x[m], y[m] = 3, p[:, 0], p[:, 2]
    # face 4: (x, y, 1)    face 5: (-x, y, -1)
    m = mz & (d[..., 2] > 0)
    p = d[m] / d[m][:, 2:3]
    face[m], x[m], y[m] = 4, p[:, 0], p[:, 1]
    m = mz & (d[..., 2] <= 0)
    p = d[m] / -d[m][:, 2:3]
    face[m], x[m], y[m] = 5, -p[:, 0], p[:, 1]
    return face, x, y


def hash_uniform(xyz, seed, quant=1.0):
    """Deterministic uniforms in [0, 1) from world positions (quantised to `quant` metres). Returns (n, 2)."""
    q = np.round(np.asarray(xyz, np.float64) / quant).astype(np.int64).astype(np.uint64)
    out = np.empty((q.shape[0], 2))
    with np.errstate(over="ignore"):
        for k in range(2):
            h = (q[:, 0] * np.uint64(0x9E3779B97F4A7C15)) ^ (q[:, 1] * np.uint64(0xC2B2AE3D27D4EB4F)) \
                ^ (q[:, 2] * np.uint64(0x165667B19E3779F9)) ^ np.uint64((seed * 2 + k) * 0x27D4EB2F165667C5 & ((1 << 64) - 1))
            h ^= h >> np.uint64(30)
            h *= np.uint64(0xBF58476D1CE4E5B9)
            h ^= h >> np.uint64(27)
            h *= np.uint64(0x94D049BB133111EB)
            h ^= h >> np.uint64(31)
            out[:, k] = (h >> np.uint64(11)).astype(np.float64) / float(1 << 53)
    return out


def jittered(xyz, area, amount, seed=31):
    """Metric positions: each node moved within its cell by up to `amount` cell sizes in the tangent plane.
    The jitter is a hash of the node's world position, so every graph that holds the node agrees."""
    if amount <= 0:
        return xyz
    r = np.linalg.norm(xyz, axis=1, keepdims=True)
    nrm = xyz / r
    ref = np.where(np.abs(nrm[:, 1:2]) < 0.9, np.array([[0.0, 1.0, 0.0]]), np.array([[1.0, 0.0, 0.0]]))
    a = np.cross(nrm, ref)
    a /= np.linalg.norm(a, axis=1, keepdims=True)
    b = np.cross(nrm, a)
    u = hash_uniform(xyz, seed) * 2 - 1
    L = np.sqrt(area)[:, None] * amount
    p = xyz + a * (u[:, :1] * L) + b * (u[:, 1:] * L)
    return p / np.linalg.norm(p, axis=1, keepdims=True) * r


def _solid_angle_F(x, y):
    return np.arctan(x * y / np.sqrt(1.0 + x * x + y * y))


def cell_solid_angle(x0, x1, y0, y1):
    """Exact solid angle of the gnomonic rectangle [x0, x1] x [y0, y1] on a unit-cube face."""
    return _solid_angle_F(x1, y1) - _solid_angle_F(x0, y1) - _solid_angle_F(x1, y0) + _solid_angle_F(x0, y0)


def face_centres(N):
    c = (np.arange(N) + 0.5) / N * 2 - 1
    x, y = np.meshgrid(c, c)  # y varies along rows (j), x along columns (i)
    return x, y


def planet_xyz(N, radius):
    x, y = face_centres(N)
    out = np.empty((6, N, N, 3))
    for f in range(6):
        out[f] = direction(f, x, y)
    return out.reshape(-1, 3) * radius


def planet_area(N, radius):
    e = np.arange(N + 1) / N * 2 - 1
    x0, y0 = np.meshgrid(e[:-1], e[:-1])
    x1, y1 = np.meshgrid(e[1:], e[1:])
    a = cell_solid_angle(x0, x1, y0, y1) * radius * radius
    return np.tile(a.reshape(-1), 6)


def _edge_metrics(xyz, area, src, dst, card, radius):
    a = xyz[src] / radius
    b = xyz[dst] / radius
    cr = np.linalg.norm(np.cross(a, b), axis=1)
    dt = np.einsum("ij,ij->i", a, b)
    dist = (np.arctan2(cr, dt) * radius).astype(np.float32)
    L = np.sqrt(area)
    clen = np.where(card, 0.5, 0.354) * L[src]
    shared = 0.5 * (L[src] + L[dst])
    cond = np.where(card, shared / np.maximum(dist, 1e-9), 0.0)
    return dist, clen.astype(np.float32), cond.astype(np.float32)


def _tangent_offsets(xyz, src, dst, dist):
    """Neighbour offsets in each node's tangent plane, scaled to the great-circle distance."""
    nrm = xyz / np.linalg.norm(xyz, axis=1, keepdims=True)
    ref = np.where(np.abs(nrm[:, 1:2]) < 0.9, np.array([[0.0, 1.0, 0.0]]), np.array([[1.0, 0.0, 0.0]]))
    a = np.cross(nrm, ref)
    a /= np.linalg.norm(a, axis=1, keepdims=True)
    b = np.cross(nrm, a)
    v = xyz[dst] - xyz[src]
    ex = np.einsum("ij,ij->i", v, a[src])
    ey = np.einsum("ij,ij->i", v, b[src])
    s = dist / np.maximum(np.hypot(ex, ey), 1e-12)
    return (ex * s).astype(np.float32), (ey * s).astype(np.float32)


def _csr(n, src, dst, card, xyz=None):
    if xyz is not None:
        # rows sorted by angle around the node (needed by D-infinity facets)
        nrm = xyz / np.linalg.norm(xyz, axis=1, keepdims=True)
        ref = np.where(np.abs(nrm[:, 1:2]) < 0.9, np.array([[0.0, 1.0, 0.0]]), np.array([[1.0, 0.0, 0.0]]))
        a = np.cross(nrm, ref)
        a /= np.linalg.norm(a, axis=1, keepdims=True)
        b = np.cross(nrm, a)
        v = xyz[dst] - xyz[src]
        ang = np.arctan2(np.einsum("ij,ij->i", v, b[src]), np.einsum("ij,ij->i", v, a[src]))
        o = np.lexsort((ang, src))
    else:
        o = np.lexsort((dst, src))
    src, dst, card = src[o], dst[o], card[o]
    counts = np.bincount(src, minlength=n)
    off = np.zeros(n + 1, np.int64)
    np.cumsum(counts, out=off[1:])
    return off, src, dst, card


JITTER = 0.35


def planet_graph(N, radius, jitter=JITTER) -> Graph:
    """Whole cube-sphere graph with 8 neighbours per cell, joined across face edges and corners.
    Processes run at jittered node positions (no preferred grid directions); g.xyz keeps the regular cell
    centres, where values are stored after to_regular (see _metric_graph)."""
    n = 6 * N * N
    xyz = planet_xyz(N, radius)
    area = planet_area(N, radius)
    mxyz = jittered(xyz, area, jitter)
    idx = np.arange(n, dtype=np.int64).reshape(6, N, N)
    fgrid = np.repeat(np.arange(6), N * N).reshape(6, N, N)
    jj, ii = np.meshgrid(np.arange(N), np.arange(N), indexing="ij")
    srcs, dsts, cards = [], [], []
    for (di, dj), card in zip(OFFSETS, CARDINAL):
        ni = ii[None] + di
        nj = jj[None] + dj
        inside = (ni >= 0) & (ni < N) & (nj >= 0) & (nj < N)
        inside = np.broadcast_to(inside, (6, N, N))
        dst = np.full((6, N, N), -1, np.int64)
        nic = np.clip(ni, 0, N - 1)
        njc = np.clip(nj, 0, N - 1)
        dst[inside] = (fgrid * N * N + njc * N + nic)[inside] if inside.any() else dst[inside]
        out = ~inside
        if out.any():
            f = fgrid[out]
            x = ((np.broadcast_to(ni, (6, N, N))[out] + 0.5) / N) * 2 - 1
            y = ((np.broadcast_to(nj, (6, N, N))[out] + 0.5) / N) * 2 - 1
            d = direction(f, x, y)
            f2, x2, y2 = dir_to_face_xy(d)
            i2 = np.clip(np.floor((x2 + 1) * 0.5 * N).astype(np.int64), 0, N - 1)
            j2 = np.clip(np.floor((y2 + 1) * 0.5 * N).astype(np.int64), 0, N - 1)
            dst[out] = f2 * N * N + j2 * N + i2
        s = idx.reshape(-1)
        d_ = dst.reshape(-1)
        keep = (d_ >= 0) & (d_ != s)
        srcs.append(s[keep])
        dsts.append(d_[keep])
        cards.append(np.full(keep.sum(), card))
    src = np.concatenate(srcs)
    dst = np.concatenate(dsts)
    card = np.concatenate(cards)
    # symmetrise and deduplicate (corners map two offsets to one cell)
    src2 = np.concatenate([src, dst])
    dst2 = np.concatenate([dst, src])
    card2 = np.concatenate([card, card])
    key = src2 * n + dst2
    order = np.lexsort((~card2, key))  # cardinal first among duplicates
    key, src2, dst2, card2 = key[order], src2[order], dst2[order], card2[order]
    first = np.ones(key.shape[0], bool)
    first[1:] = key[1:] != key[:-1]
    src2, dst2, card2 = src2[first], dst2[first], card2[first]
    off, src2, dst2, card2 = _csr(n, src2, dst2, card2, mxyz)
    return _metric_graph(off, src2, dst2, card2, xyz, mxyz, area, radius)


def _metric_graph(off, src, dst, card, xyz, mxyz, area, radius) -> Graph:
    """All processes run in the jittered geometry (node i sits at mxyz_i): distances, slopes and flow directions
    have no preferred grid direction. Heights computed there are samples at the jittered positions; levels.py and
    lem.py convert them to the regular cell centres (to_regular) before they are saved or handed to a child.
    jx, jy: the node's jitter (mxyz - xyz) in its tangent frame, the frame of ex, ey."""
    dist, clen, cond = _edge_metrics(mxyz, area, src, dst, card, radius)
    ex, ey = _tangent_offsets(mxyz, src, dst, dist)
    nrm = mxyz / np.linalg.norm(mxyz, axis=1, keepdims=True)
    ref = np.where(np.abs(nrm[:, 1:2]) < 0.9, np.array([[0.0, 1.0, 0.0]]), np.array([[1.0, 0.0, 0.0]]))
    a = np.cross(nrm, ref)
    a /= np.linalg.norm(a, axis=1, keepdims=True)
    b = np.cross(nrm, a)
    v = mxyz - xyz
    jx = np.einsum("ij,ij->i", v, a).astype(np.float32)
    jy = np.einsum("ij,ij->i", v, b).astype(np.float32)
    return Graph(off=off, nbr=dst.astype(np.int32), dist=dist, clen=clen, cond=cond, area=area, xyz=xyz,
                 ex=ex, ey=ey, jx=jx, jy=jy)


def tile_xy(face, N, i0, j0, nx, ny):
    """Face coordinates of a planar tile of the face-N grid covering cells i0..i0+nx-1, j0..j0+ny-1
    (indices may lie outside [0, N): the gnomonic plane extends across the face edge)."""
    xi = ((np.arange(i0, i0 + nx) + 0.5) / N) * 2 - 1
    yj = ((np.arange(j0, j0 + ny) + 0.5) / N) * 2 - 1
    x, y = np.meshgrid(xi, yj)
    return x, y


def tile_graph(face, N, i0, j0, nx, ny, radius, jitter=JITTER) -> Graph:
    """Planar 8-neighbour grid on the (extended) gnomonic plane of `face`, metric from the sphere
    (jittered positions as in planet_graph)."""
    x, y = tile_xy(face, N, i0, j0, nx, ny)
    xyz = direction(face, x, y).reshape(-1, 3) * radius
    h = 1.0 / N * 2
    xe = ((np.arange(i0, i0 + nx + 1)) / N) * 2 - 1
    ye = ((np.arange(j0, j0 + ny + 1)) / N) * 2 - 1
    X0, Y0 = np.meshgrid(xe[:-1], ye[:-1])
    X1, Y1 = np.meshgrid(xe[1:], ye[1:])
    area = (cell_solid_angle(X0, X1, Y0, Y1) * radius * radius).reshape(-1)
    n = nx * ny
    jj, ii = np.meshgrid(np.arange(ny), np.arange(nx), indexing="ij")
    srcs, dsts, cards = [], [], []
    for (di, dj), card in zip(OFFSETS, CARDINAL):
        ni, nj = ii + di, jj + dj
        ok = (ni >= 0) & (ni < nx) & (nj >= 0) & (nj < ny)
        srcs.append((jj * nx + ii)[ok])
        dsts.append((nj * nx + ni)[ok])
        cards.append(np.full(ok.sum(), card))
    src = np.concatenate(srcs).astype(np.int64)
    dst = np.concatenate(dsts).astype(np.int64)
    card = np.concatenate(cards)
    mxyz = jittered(xyz, area, jitter)
    off, src, dst, card = _csr(n, src, dst, card, mxyz)
    del h
    return _metric_graph(off, src, dst, card, xyz, mxyz, area, radius)


# ----------------------------------------------------------------------------------------------------------------
# Sampling cube-sphere fields at arbitrary directions (bilinear on faces padded across edges).

def pad_faces(field, N, pad=2):
    """Return (6, N + 2 pad, N + 2 pad [, C]) with the border filled from the neighbouring faces."""
    f = field.reshape((6, N, N) + field.shape[1:]) if field.shape[0] == 6 * N * N else field
    M = N + 2 * pad
    out = np.empty((6, M, M) + f.shape[3:], f.dtype)
    out[:, pad:pad + N, pad:pad + N] = f
    k = np.arange(-pad, N + pad)
    X, Y = np.meshgrid((k + 0.5) / N * 2 - 1, (k + 0.5) / N * 2 - 1)
    border = np.ones((M, M), bool)
    border[pad:pad + N, pad:pad + N] = False
    for face in range(6):
        d = direction(face, X[border], Y[border])
        f2, x2, y2 = dir_to_face_xy(d)
        i2 = np.clip(np.floor((x2 + 1) * 0.5 * N).astype(np.int64), 0, N - 1)
        j2 = np.clip(np.floor((y2 + 1) * 0.5 * N).astype(np.int64), 0, N - 1)
        out[face][border] = f[f2, j2, i2]
    return out


class FaceSampler:
    """Bilinear (or bicubic) lookup of a planet field (6 N N [, C]) at directions."""

    def __init__(self, field, N, pad=2):
        self.N = N
        self.pad = pad
        self.p = pad_faces(np.asarray(field), N, pad)

    def __call__(self, d, cubic=False):
        d = np.asarray(d, np.float64).reshape(-1, 3)
        face, x, y = dir_to_face_xy(d)
        N, pad = self.N, self.pad
        fx = (x + 1) * 0.5 * N - 0.5 + pad
        fy = (y + 1) * 0.5 * N - 0.5 + pad
        M = N + 2 * pad
        if not cubic:
            i0 = np.clip(np.floor(fx).astype(np.int64), 0, M - 2)
            j0 = np.clip(np.floor(fy).astype(np.int64), 0, M - 2)
            tx = np.clip(fx - i0, 0, 1)
            ty = np.clip(fy - j0, 0, 1)
            P = self.p
            if P.ndim == 4:
                tx = tx[:, None]
                ty = ty[:, None]
            v00 = P[face, j0, i0]
            v10 = P[face, j0, i0 + 1]
            v01 = P[face, j0 + 1, i0]
            v11 = P[face, j0 + 1, i0 + 1]
            return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty
        # Catmull-Rom bicubic (needs pad >= 2)
        i1 = np.clip(np.floor(fx).astype(np.int64), 1, M - 3)
        j1 = np.clip(np.floor(fy).astype(np.int64), 1, M - 3)
        tx = fx - i1
        ty = fy - j1

        def w(t):
            t2, t3 = t * t, t * t * t
            return [(-t3 + 2 * t2 - t) * 0.5, (3 * t3 - 5 * t2 + 2) * 0.5, (-3 * t3 + 4 * t2 + t) * 0.5,
                    (t3 - t2) * 0.5]
        wx, wy = w(tx), w(ty)
        P = self.p
        acc = 0.0
        for b in range(4):
            row = 0.0
            for a in range(4):
                row = row + wx[a] * P[face, j1 - 1 + b, i1 - 1 + a]
            acc = acc + wy[b] * row
        return acc


def downsample_planet(field, N, k):
    """Area-free block mean of a planet field from N to N // k per face (nested grids)."""
    f = field.reshape(6, N // k, k, N // k, k, *field.shape[1:])
    return f.mean(axis=(2, 4)).reshape(6 * (N // k) * (N // k), *field.shape[1:])
