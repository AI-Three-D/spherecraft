"""Nested levels: each level refines its parent by a factor of 4 in grid spacing.

A level's inputs are all functions of its parent's output and of world-anchored fields:
    target      parent heights, bicubic at the child cells (the projection keeps the child's low-pass on it)
    inflow      parent discharge and sediment flux entering the window where parent rivers cross its rim
    ocean       the game's coastline (height <= sea level) at the level's resolution, but only water connected to
                the parent's sea (L0: to a sea of at least MIN_SEA_KM2); the oracle owns all other water, so
                inland ground below sea level is land, and a lake if it holds water
    climate     game temperature and humidity -> runoff (erosion climate and today's)
    rock        world-anchored rock field with octaves down to the level's resolution
    roughness   world-anchored initial roughness in the level's own band
A child therefore keeps the parent's rivers, divides and broad shapes, and adds valleys, ridges and streams in
the band below about three parent cells.

Windows ("regions") are rectangles on one cube face's gnomonic plane, extended beyond the face edge when needed.
The outermost ring is fixed at the parent's height (a base level), except beside the parent's rivers where they
enter (entry_rim): water leaves a window only where it can drain to a fixed rim cell. The halo between the rim
and the core absorbs rim effects and is discarded.
"""
from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass, asdict

import numpy as np

from . import core, sphere, climate, lem, fields, hydro, tectonics

# The planet's radius (m). The game's input export says which it is for (inputs/planet-*.json "radius"); the runners
# check it. Set ORACLE_RADIUS_M for another planet: every landform scale in the oracle is in metres on the ground (a
# bigger planet has more provinces of the same size), and N per face sets the cell size (2 R / N at face centres).
R_PLANET = float(os.environ.get("ORACLE_RADIUS_M", 131072.0))
SEA = -50.0
MIN_SEA_KM2 = 1000.0     # L0: below-sea-level components smaller than this are land (inland basins)


@dataclass
class LevelSpec:
    level: int
    N: int                  # cells per cube-face edge
    params: lem.ProcessParams
    noise_amp: float        # initial roughness amplitude (m)
    noise_top: float        # top wavelength of the roughness (m)
    # coupling to the parent: "lowpass" pulls the surface's low-pass (params.sigma) to the parent upsampled's;
    # "block" holds every 4x4 block mean to the parent upsampled's exactly (BlockProjector). Block means are the
    # cleaner hierarchy but a box constraint cannot see a pattern at exactly the block period and resists the
    # slightly longer ones, so the child's valleys lock onto the parent grid (valley curvature peaks at block
    # centres, a coherent 2-5 m in-block pattern at L1) and blocks fight the child's own drainage (more lakes).
    coupling: str = "lowpass"
    # initial surface: the parent upsampled, low-passed at this many parent cells (0 = as is), plus roughness
    init_sigma_cells: float = 0.0


def check_radius(radius, what):
    """Stop when an input or a parent level is for another planet than the one the oracle runs at, or does not say
    which planet it is for: a radius must be given, finite and positive, and within 1e-6 of R_PLANET."""
    try:
        r = float(radius)
    except (TypeError, ValueError):
        raise SystemExit(f"{what} does not give the planet's radius ({radius!r}), so it cannot be checked against the "
                         f"oracle's {R_PLANET:.0f} m")
    if not np.isfinite(r) or r <= 0.0:
        raise SystemExit(f"{what} gives an invalid planet radius ({radius!r})")
    if abs(r - R_PLANET) > 1e-6 * R_PLANET:
        raise SystemExit(f"{what} is for a planet of radius {r:.0f} m, the oracle runs at {R_PLANET:.0f} m:"
                         " set ORACLE_RADIUS_M")


def input_radius(path):
    """The radius the game's input export (path.f32, with path.json beside it) is for, or None."""
    j = os.path.splitext(path)[0] + ".json"
    if not os.path.exists(j):
        return None
    with open(j) as f:
        return json.load(f).get("radius")


def face_dx(N):
    return 2.0 * R_PLANET / N


# ----------------------------------------------------------------------------------------------------------------
# Provenance of a tectonic level: the forcing it ran under. A child level rebuilds its parent's uplift history from
# the provinces (tectonic_forcing), so it must run with the same constants and code: it adopts the parent's recorded
# constants, recomputes a fingerprint of the forcing (provinces and uplift rates at fixed points) and stops if it
# differs from the parent's, so a changed constant or formula cannot silently give a child another history.

FORCING_SCHEMA = 1
FORCING_FILE = "forcing_fingerprint.npy"
_FORCING_MODULES = {"tectonics": tectonics, "climate": climate}


def forcing_config():
    """Every numeric module constant of oracle/tectonics.py and oracle/climate.py, as {"module.NAME": value}."""
    out = {}
    for name, mod in _FORCING_MODULES.items():
        for k, v in vars(mod).items():
            if k.isupper() and isinstance(v, (int, float)) and not isinstance(v, bool):
                out[f"{name}.{k}"] = float(v)
    return out


def _forcing_key(key):
    if "." in key:
        return key
    hits = [f"{n}.{key}" for n, m in _FORCING_MODULES.items() if hasattr(m, key)]
    if len(hits) != 1:
        raise SystemExit(f"forcing constant {key!r}: {'unknown' if not hits else 'ambiguous: ' + ', '.join(hits)}")
    return hits[0]


def apply_forcing_config(cfg):
    """Set the forcing constants (keys "module.NAME", or a NAME found in one module only) for this process."""
    for key, v in cfg.items():
        name, k = _forcing_key(key).split(".", 1)
        mod = _FORCING_MODULES.get(name)
        if mod is None or not (k.isupper() and isinstance(getattr(mod, k, None), (int, float))):
            raise SystemExit(f"unknown forcing constant {key!r}")
        setattr(mod, k, type(getattr(mod, k))(v))


def parse_forcing_overrides(text):
    """'HILLS=0.25,tectonics.SWELL=0.3' -> {"HILLS": 0.25, "tectonics.SWELL": 0.3}"""
    out = {}
    for kv in filter(None, (text or "").split(",")):
        k, v = kv.split("=")
        out[k.strip()] = float(v)
    return out


def forcing_fingerprint(n=4096):
    """The provinces' fields and the uplift rate through the history at n fixed points (a Fibonacci sphere), at
    L0's spacing whatever the level (so dx-dependent octaves compare like with like)."""
    k = np.arange(n) + 0.5
    y = 1.0 - 2.0 * k / n
    r = np.sqrt(1.0 - y * y)
    a = np.pi * (3.0 - np.sqrt(5.0)) * k
    xyz = np.stack([r * np.cos(a), y, r * np.sin(a)], axis=1) * R_PLANET
    p = tectonics.provinces(xyz, 2.0 * R_PLANET / 256)
    cols = [np.broadcast_to(np.asarray(v, np.float64), (n,)) for v in vars(p).values() if v is not None]
    cols += [tectonics.uplift_rate(p, t) for t in (0.0, 0.25, 0.5, 0.75, 0.9, 1.0)]
    return np.stack(cols, axis=1)


def forcing_record(out_dir, adopted=None):
    """Save this process's forcing fingerprint in out_dir and return the record for its meta.json."""
    np.save(os.path.join(out_dir, FORCING_FILE), forcing_fingerprint())
    rec = {"schema": FORCING_SCHEMA, "radius": R_PLANET, "config": forcing_config(), "fingerprint": FORCING_FILE}
    if adopted:
        rec.update(adopted)
    return rec


def adopt_parent_forcing(parent_dir):
    """Run this process under a tectonic parent's forcing: its recorded constants, checked by its fingerprint. A
    parent from before the record (2026-12-10) needs ORACLE_LEGACY_FORCING: a JSON file of its constants (see
    legacy_forcing/), or "defaults" to accept this code's. Returns what to add to the child's record, or None for a
    parent that is not tectonic."""
    meta = json.load(open(os.path.join(parent_dir, "meta.json")))
    if not meta.get("tectonic", False):
        return None
    rec = meta.get("forcing")
    if rec is None:
        legacy = os.environ.get("ORACLE_LEGACY_FORCING")
        if not legacy:
            raise SystemExit(f"{parent_dir} does not record the forcing it ran under (it was built before 2026-12-10). A "
                             "child rebuilds the tectonic history from the constants, so it would use this code's, "
                             "which may differ. Set ORACLE_LEGACY_FORCING to a JSON file of the parent's constants "
                             "(tools/erosion-oracle/legacy_forcing/), or to 'defaults' to accept this code's.")
        cfg = {} if legacy == "defaults" else json.load(open(legacy))
        apply_forcing_config(cfg)
        return {"legacy": legacy, "legacy_overrides": cfg}
    if rec.get("schema") != FORCING_SCHEMA:
        raise SystemExit(f"{parent_dir}: forcing record schema {rec.get('schema')}, this code reads {FORCING_SCHEMA}")
    check_radius(rec.get("radius"), f"{parent_dir} (its forcing)")
    apply_forcing_config(rec["config"])
    want = np.load(os.path.join(parent_dir, rec["fingerprint"]))
    got = forcing_fingerprint(want.shape[0])
    if want.shape != got.shape or not np.allclose(got, want, rtol=1e-9, atol=1e-12):
        diff = np.abs(got - want).max() if want.shape == got.shape else f"shape {got.shape} vs {want.shape}"
        raise SystemExit(f"{parent_dir}: with its constants, this code's tectonic forcing differs from the one the "
                         f"parent ran under (max difference {diff}): the provinces or the uplift history changed in "
                         "the code since. Rebuild the parent, or restore the code it was built with.")
    out = {"from_parent": os.path.abspath(parent_dir)}
    for k in ("legacy", "legacy_overrides"):
        if k in rec:
            out[k] = rec[k]
    return out


# L1+ coupling scale in parent cells: the child matches the parent upsampled within a few metres at 2 and 4
# parent cells and is free below about 2 (a parent height is a point value, so its own cell-scale detail is not
# a reliable mean). Tested against block means and sigma 0.5 and 1.1 on two L1 windows and two L2 sites.
SIGMA_PARENT_CELLS = 0.75


def level_spec(level: int) -> LevelSpec:
    """Frozen per-level settings. Spacing at face centre: L0 1024 m, L1 256 m, L2 64 m, L3 16 m."""
    N = 256 * 4 ** level
    dxp = face_dx(N // 4) if level > 0 else 0.0
    if level == 0:
        P = lem.ProcessParams(dt=20e3, steps=1000, K=1.0e-5, G=1.0, D=0.05, sc=0.6, a_channel=2.0e6,
                              sigma=6000.0)
        return LevelSpec(0, N, P, 30.0, 4000.0)
    if level == 1:
        P = lem.ProcessParams(dt=10e3, steps=500, K=1.0e-5, G=1.0, D=0.02, sc=0.75, a_channel=2.0e5,
                              sigma=SIGMA_PARENT_CELLS * dxp, log_every=50)
        return LevelSpec(1, N, P, 15.0, 2 * dxp)
    if level == 2:
        P = lem.ProcessParams(dt=4e3, steps=500, K=1.0e-5, G=1.0, D=0.02, sc=0.85, a_channel=2.0e4,
                              sigma=SIGMA_PARENT_CELLS * dxp, log_every=50)
        return LevelSpec(2, N, P, 6.0, 2 * dxp)
    if level == 3:
        P = lem.ProcessParams(dt=1.5e3, steps=600, K=1.0e-5, G=1.0, D=0.01, sc=0.95, a_channel=1.0e4,
                              sigma=SIGMA_PARENT_CELLS * dxp, log_every=50)
        return LevelSpec(3, N, P, 2.0, 2 * dxp)
    raise ValueError(level)


# ----------------------------------------------------------------------------------------------------------------
# Face-plane coordinates for a fixed face (no dominant-face switch), valid for directions in its hemisphere.

_FACE_NORMAL = np.array([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]], np.float64)


def face_plane_xy(face, d):
    d = np.asarray(d, np.float64).reshape(-1, 3)
    w = d @ _FACE_NORMAL[face]
    ok = w > 1e-6
    p = d / np.where(ok, w, 1.0)[:, None]
    if face == 0:
        x, y = -p[:, 2], p[:, 1]
    elif face == 1:
        x, y = p[:, 2], p[:, 1]
    elif face == 2:
        x, y = p[:, 0], -p[:, 2]
    elif face == 3:
        x, y = p[:, 0], p[:, 2]
    elif face == 4:
        x, y = p[:, 0], p[:, 1]
    else:
        x, y = -p[:, 0], p[:, 1]
    x = np.where(ok, x, np.inf)
    y = np.where(ok, y, np.inf)
    return x, y


@dataclass
class Region:
    face: int
    N: int
    i0: int
    j0: int
    nx: int
    ny: int
    halo: int

    @staticmethod
    def around(direction, N, core_cells, halo):
        f, x, y = sphere.dir_to_face_xy(np.asarray(direction, np.float64).reshape(1, 3))
        f, x, y = int(f[0]), float(x[0]), float(y[0])
        ic = int(np.floor((x + 1) * 0.5 * N))
        jc = int(np.floor((y + 1) * 0.5 * N))
        n = core_cells + 2 * halo
        n = (n + 3) // 4 * 4
        return Region(f, N, (ic - n // 2) // 4 * 4, (jc - n // 2) // 4 * 4, n, n, halo)

    def child(self, core_cells, halo):
        """Window at 4x the resolution centred on this region's centre."""
        N = self.N * 4
        ic = (self.i0 + self.nx // 2) * 4 + 2
        jc = (self.j0 + self.ny // 2) * 4 + 2
        n = core_cells + 2 * halo
        n = (n + 3) // 4 * 4
        return Region(self.face, N, (ic - n // 2) // 4 * 4, (jc - n // 2) // 4 * 4, n, n, halo)

    def xy(self):
        return sphere.tile_xy(self.face, self.N, self.i0, self.j0, self.nx, self.ny)

    def frac_index(self, d):
        """Fractional (column, row) indices of directions in this region's grid."""
        x, y = face_plane_xy(self.face, d)
        fi = (x + 1) * 0.5 * self.N - 0.5 - self.i0
        fj = (y + 1) * 0.5 * self.N - 0.5 - self.j0
        return fi, fj

    def core_mask(self):
        m = np.zeros((self.ny, self.nx), bool)
        m[self.halo:self.ny - self.halo, self.halo:self.nx - self.halo] = True
        return m

    def to_dict(self):
        return asdict(self)


def bicubic_grid(arr, fi, fj):
    """Catmull-Rom sample of a 2D array at fractional indices (clamped)."""
    ny, nx = arr.shape
    i1 = np.clip(np.floor(fi).astype(np.int64), 1, nx - 3)
    j1 = np.clip(np.floor(fj).astype(np.int64), 1, ny - 3)
    tx = np.clip(fi - i1, 0, 1)
    ty = np.clip(fj - j1, 0, 1)

    def w(t):
        t2, t3 = t * t, t * t * t
        return [(-t3 + 2 * t2 - t) * 0.5, (3 * t3 - 5 * t2 + 2) * 0.5, (-3 * t3 + 4 * t2 + t) * 0.5, (t3 - t2) * 0.5]
    wx, wy = w(tx), w(ty)
    acc = 0.0
    for b in range(4):
        row = 0.0
        for a in range(4):
            row = row + wx[a] * arr[j1 - 1 + b, i1 - 1 + a]
        acc = acc + wy[b] * row
    return acc


def bilinear_grid(arr, fi, fj):
    ny, nx = arr.shape[:2]
    i0 = np.clip(np.floor(fi).astype(np.int64), 0, nx - 2)
    j0 = np.clip(np.floor(fj).astype(np.int64), 0, ny - 2)
    tx = np.clip(fi - i0, 0, 1)
    ty = np.clip(fj - j0, 0, 1)
    return ((arr[j0, i0] * (1 - tx) + arr[j0, i0 + 1] * tx) * (1 - ty)
            + (arr[j0 + 1, i0] * (1 - tx) + arr[j0 + 1, i0 + 1] * tx) * ty)


# ----------------------------------------------------------------------------------------------------------------
# The parent-child constraint: every 4x4 block of child cells averages to its parent cell.

def _cubic_w(t):
    t2, t3 = t * t, t * t * t
    return np.stack([(-t3 + 2 * t2 - t) * 0.5, (3 * t3 - 5 * t2 + 2) * 0.5, (-3 * t3 + 4 * t2 + t) * 0.5,
                     (t3 - t2) * 0.5], axis=-1).astype(np.float32)


class Bicubic:
    """Precomputed Catmull-Rom taps from a 2D (or stacked 3D) grid to scattered points."""

    def __init__(self, fi, fj, ny, nx, layer=None):
        i1 = np.clip(np.floor(fi).astype(np.int64), 1, nx - 3)
        j1 = np.clip(np.floor(fj).astype(np.int64), 1, ny - 3)
        self.wx = _cubic_w(np.clip(fi - i1, 0, 1))
        self.wy = _cubic_w(np.clip(fj - j1, 0, 1))
        base = (j1 - 1) * nx + (i1 - 1)
        if layer is not None:
            base = base + layer.astype(np.int64) * nx * ny
        self.base = base
        self.nx = nx

    def __call__(self, grid):
        g = np.asarray(grid, np.float64).reshape(-1)
        acc = np.zeros(self.base.shape[0])
        for b in range(4):
            row = np.zeros(self.base.shape[0])
            for a in range(4):
                row += self.wx[:, a] * g[self.base + b * self.nx + a]
            acc += self.wy[:, b] * row
        return acc


class BlockProjector:
    """Increment that restores block means to the parent's: e_b = mean over the free cells of block b of
    (target - h), prolongated bicubically to the child cells. Blocks without free cells carry no correction.

    target is the parent upsampled (bicubic) to the child cells, so a block is held to the mean of the parent's
    interpolant over that block, not to the parent's value at the block centre. A parent height is a point
    value (a channel or a ridge crest at coarse resolution), not a cell mean: holding a 4x4 block that contains
    a resolved valley and its sides to the parent's channel height forces the child's channel far below the
    parent's, block by block, which strings ponds along valley floors. With the interpolant's means the child's
    residual (h - target) has zero block means exactly."""

    def __init__(self, block_id, n_blocks, target, area, free, prolong, pad_index=None, pad_shape=None):
        self.block_id = block_id
        self.nb = n_blocks
        self.target = np.asarray(target, np.float64)
        self.free = free
        m = free & (block_id >= 0)
        self.m = m
        self.bm = block_id[m]
        self.aw = area[m]
        self.asum = np.bincount(self.bm, weights=self.aw, minlength=n_blocks)
        self.prolong = prolong
        self.pad_index = pad_index
        self.pad_shape = pad_shape   # (ny, nx) of a window's block grid: edge-replicated by 2 before prolongation

    def block_means(self, h):
        s = np.bincount(self.bm, weights=self.aw * h[self.m], minlength=self.nb)
        with np.errstate(invalid="ignore", divide="ignore"):
            return np.where(self.asum > 0, s / np.maximum(self.asum, 1e-30), np.nan)

    def __call__(self, h):
        e = self.block_means(self.target - h)
        e = np.where(np.isfinite(e), e, 0.0)
        if self.pad_index is not None:
            e = e[self.pad_index]
        elif self.pad_shape is not None:
            e = np.pad(e.reshape(self.pad_shape), 2, mode="edge")
        return self.prolong(e)


def planet_pad_index(N, pad=2):
    """Flat indices into a (6 N N) planet field that fill a (6, N + 2 pad, N + 2 pad) padded array."""
    ids = np.arange(6 * N * N, dtype=np.int64)
    return sphere.pad_faces(ids, N, pad).reshape(-1)


def planet_block_projector(g, child_N, target, status):
    """Whole-planet child (N) of a whole-planet parent (N/4); target = parent upsampled to the child cells."""
    Np = child_N // 4
    f = np.repeat(np.arange(6), child_N * child_N)
    k = np.arange(child_N * child_N)
    j, i = np.tile(k // child_N, 6), np.tile(k % child_N, 6)
    block = (f * Np * Np + (j // 4) * Np + (i // 4)).astype(np.int64)
    free = status == 0
    pad = 2
    # child centre in padded parent-grid fractional coordinates (same face, nested exactly)
    fi = (i + 0.5) / 4 - 0.5 + pad
    fj = (j + 0.5) / 4 - 0.5 + pad
    M = Np + 2 * pad
    prolong = Bicubic(fi, fj, M, M, layer=f)
    return BlockProjector(block, 6 * Np * Np, target, g.area, free, prolong, planet_pad_index(Np, pad))


def region_block_projector(g, region, target, status):
    """Window child: blocks are the parent cells under the window (window aligned to 4 cells); target = parent
    upsampled to the child cells."""
    nbx, nby = region.nx // 4, region.ny // 4
    jj, ii = np.meshgrid(np.arange(region.ny), np.arange(region.nx), indexing="ij")
    block = ((jj // 4) * nbx + (ii // 4)).reshape(-1).astype(np.int64)
    fi = ((ii + 0.5) / 4 - 0.5).reshape(-1) + 2
    fj = ((jj + 0.5) / 4 - 0.5).reshape(-1) + 2
    prolong = Bicubic(fi, fj, nby + 4, nbx + 4)
    return BlockProjector(block, nbx * nby, target, g.area, status == 0, prolong, pad_shape=(nby, nbx))


# ----------------------------------------------------------------------------------------------------------------
# Parents: the whole planet (level 0 or 1) or a region of the previous level.

class PlanetParent:
    def __init__(self, directory):
        self.dir = directory
        meta = json.load(open(os.path.join(directory, "meta.json")))
        check_radius(meta.get("radius"), directory)
        self.N = meta["N"]
        self.level = meta.get("level", 0)
        self._cache = {}
        self.xyz = sphere.planet_xyz(self.N, R_PLANET)

    def field(self, name):
        if name not in self._cache:
            self._cache[name] = np.load(os.path.join(self.dir, name + ".npy"))
        return self._cache[name]

    def sample(self, name, d, cubic=True):
        s = sphere.FaceSampler(self.field(name).astype(np.float64), self.N, pad=2)
        return s(d, cubic=cubic)

    def sample_array(self, arr, d, cubic=False):
        return sphere.FaceSampler(np.asarray(arr, np.float64), self.N, pad=2)(d, cubic=cubic)

    def nodes_near(self, region: Region, margin_cells=3):
        """Parent node indices whose position falls within the region's window plus a margin."""
        fi, fj = region.frac_index(self.xyz / R_PLANET)
        k = (region.N // self.N) * margin_cells
        m = (fi > -k) & (fi < region.nx + k) & (fj > -k) & (fj < region.ny + k)
        return np.nonzero(m)[0]


class RegionParent:
    def __init__(self, directory):
        self.dir = directory
        meta = json.load(open(os.path.join(directory, "meta.json")))
        check_radius(meta.get("radius"), directory)
        self.region = Region(**meta["region"])
        self.N = self.region.N
        self.level = meta["level"]
        self._cache = {}
        x, y = self.region.xy()
        self.xyz = sphere.direction(self.region.face, x, y).reshape(-1, 3) * R_PLANET

    def field(self, name):
        if name not in self._cache:
            self._cache[name] = np.load(os.path.join(self.dir, name + ".npy"))
        return self._cache[name]

    def sample(self, name, d, cubic=True):
        a = self.field(name).astype(np.float64).reshape(self.region.ny, self.region.nx)
        fi, fj = self.region.frac_index(d)
        return bicubic_grid(a, fi, fj) if cubic else bilinear_grid(a, fi, fj)

    def sample_array(self, arr, d, cubic=False):
        a = np.asarray(arr, np.float64).reshape(self.region.ny, self.region.nx)
        fi, fj = self.region.frac_index(d)
        return bicubic_grid(a, fi, fj) if cubic else bilinear_grid(a, fi, fj)

    def nodes_near(self, region: Region, margin_cells=3):
        fi, fj = region.frac_index(self.xyz / R_PLANET)
        k = (region.N // self.N) * margin_cells
        m = (fi > -k) & (fi < region.nx + k) & (fj > -k) & (fj < region.ny + k)
        return np.nonzero(m)[0]


def open_parent(directory):
    meta = json.load(open(os.path.join(directory, "meta.json")))
    return RegionParent(directory) if "region" in meta else PlanetParent(directory)


class GameInput:
    """The game's sampled planet (height, temperature, humidity) at the best resolution available."""

    def __init__(self, path, N):
        check_radius(input_radius(path), path)
        a = np.fromfile(path, np.float32).reshape(6 * N * N, 4).astype(np.float64)
        self.N = N
        self.h = sphere.FaceSampler(a[:, 0], N, pad=2)
        self.t = sphere.FaceSampler(a[:, 1], N, pad=2)
        self.u = sphere.FaceSampler(a[:, 2], N, pad=2)


# ----------------------------------------------------------------------------------------------------------------

def inflow_from_parent(parent, region: Region):
    """Discharge (m^3/yr) and sediment flux (m^3/yr) entering the window from parent nodes outside it.

    Each parent node outside the window whose receiver lies inside hands its whole outflow to the child cell at
    the receiver's position (clamped one cell inside the fixed rim). Total inflow is conserved exactly."""
    idx = parent.nodes_near(region, margin_cells=3)
    rcv = parent.field("receiver_erosion")
    Q = parent.field("Q_erosion").astype(np.float64)
    qs = parent.field("qs").astype(np.float64)
    idx = idx[rcv[idx] >= 0]
    r = rcv[idx]
    fi_p, fj_p = region.frac_index(parent.xyz[idx] / R_PLANET)
    fi_r, fj_r = region.frac_index(parent.xyz[r] / R_PLANET)

    def inside(fi, fj):
        return (fi >= 0.5) & (fi <= region.nx - 1.5) & (fj >= 0.5) & (fj <= region.ny - 1.5)
    cross = ~inside(fi_p, fj_p) & inside(fi_r, fj_r)
    qin = np.zeros(region.nx * region.ny)
    sin = np.zeros(region.nx * region.ny)
    ci = np.clip(np.rint(fi_r[cross]).astype(np.int64), 1, region.nx - 2)
    cj = np.clip(np.rint(fj_r[cross]).astype(np.int64), 1, region.ny - 2)
    np.add.at(qin, cj * region.nx + ci, Q[idx[cross]])
    np.add.at(sin, cj * region.nx + ci, qs[idx[cross]])
    return qin, sin, int(cross.sum())


ENTRY_Q_MIN_M3S = 0.25      # inflows from this discharge up keep the rim beside them closed (entry_rim)
ENTRY_REACH_CELLS = 8       # that far along the rim (child cells; two parent cells) from the injection cell


def entry_rim(region: Region, qin, rim, q_min_m3s=ENTRY_Q_MIN_M3S, reach=ENTRY_REACH_CELLS):
    """Rim cells beside the parent's rivers where they enter the window: these are not outlets.

    The rim is fixed at the parent's height and every fixed cell is a base level. Where a river enters, the rim
    cell on its channel is the parent's channel floor, which the child's own floor a few cells in can rise above
    (the parent's floor between its nodes is not monotone, and the child's valley aggrades); the river injected
    there then drains straight back out through the rim and never reaches the core, leaving its valley to local
    runoff (a chain of ponds where the parent has a 41 m^3/s river). Water may leave the window only where it
    does in the parent, so the rim within `reach` cells of a significant injection cell is left free."""
    big = np.asarray(qin).reshape(region.ny, region.nx) >= q_min_m3s * hydro.YEAR_S
    near = np.zeros_like(big)
    js, iz = np.nonzero(big)
    for j, i in zip(js, iz):
        near[max(0, j - reach):j + reach + 1, max(0, i - reach):i + reach + 1] = True
    return near.reshape(-1) & np.asarray(rim, bool)


def sea_mask(g, below, keep=None, min_area_m2=None):
    """Connected components (over graph g) of the cells in `below` that contain a `keep` cell, or (min_area_m2)
    whose area is at least that. Returns a bool mask."""
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import connected_components
    below = np.asarray(below, bool)
    idx = np.nonzero(below)[0]
    out = np.zeros(below.size, bool)
    if idx.size == 0:
        return out
    pos = np.full(below.size, -1, np.int64)
    pos[idx] = np.arange(idx.size)
    src = np.repeat(np.arange(g.n, dtype=np.int64), np.diff(g.off))
    dst = g.nbr.astype(np.int64)
    m = below[src] & below[dst]
    A = csr_matrix((np.ones(int(m.sum()), np.int8), (pos[src[m]], pos[dst[m]])), shape=(idx.size, idx.size))
    _, lab = connected_components(A, directed=False)
    good = np.zeros(int(lab.max()) + 1, bool)
    if keep is not None:
        good[lab[np.asarray(keep, bool)[idx]]] = True
    if min_area_m2 is not None:
        good |= np.bincount(lab, weights=g.area[idx]) >= min_area_m2
    out[idx] = good[lab]
    return out


def child_sea(g, h_game, parent, d):
    """A level's sea: game cells at or below sea level, in components that reach the parent's sea."""
    parent_sea = parent.sample("h", d, cubic=False) <= SEA + 0.25
    return sea_mask(g, h_game <= SEA, keep=parent_sea)


INLAND_FLOOR = -1.0e4   # no floor: inland ground the game has below sea level may stay there (a lake or a pan)


def land_floor(h_game, ocean):
    """Lowest height land may erode to: just above sea level where the game has land (so no dry ground below sea
    level beside the sea), none where the game has inland ground below sea level (basins such as the Dead Sea
    or Death Valley are natural; clipping them at the floor made dead-flat plains)."""
    return np.where(~np.asarray(ocean, bool) & (h_game <= SEA), INLAND_FLOOR, SEA + 0.5)


def clamp_target(target, h_game, ocean, rim=None):
    """Sea at sea level, rim (windows) not below it, land at least at its floor."""
    t = np.maximum(target, land_floor(h_game, ocean))
    if rim is not None:
        t = np.where(rim, np.maximum(target, SEA), t)
    return np.where(ocean, SEA, t)


def initial_surface(g, target, status, spec, dx, floor):
    """Parent upsampled (optionally low-passed at spec.init_sigma_cells parent cells, fixed cells held) plus the
    level's roughness on free cells, not below the floor; fixed cells (ocean, window rim) start at the target."""
    base = target
    if spec.init_sigma_cells > 0:
        base = core.lowpass(g, target - SEA, spec.init_sigma_cells * 4.0 * dx, fixed=status) + SEA
    init = base + np.where(status == 0, fields.roughness(g.xyz, dx, spec.noise_amp, spec.noise_top), 0.0)
    return np.where(status != 0, target, np.maximum(init, floor))


def parent_is_tectonic(parent_dir):
    """Whether a level was made from the planet's tectonic history (oracle/tectonics.py), all the way up."""
    meta = json.load(open(os.path.join(parent_dir, "meta.json")))
    return bool(meta.get("tectonic", False))


def child_start_frac(level, run_years=None):
    """The fraction of a level's run after which its child level's run begins, so that both end together (the
    child refines the end of its parent's history). None for the last level. run_years: this level's own run
    length if it is not its spec's (L0 run with other --dt/--steps)."""
    if level >= 3:
        return None
    a, b = level_spec(level).params, level_spec(level + 1).params
    own = run_years if run_years is not None else a.dt * a.steps
    return max(0.0, 1.0 - b.dt * b.steps / own)


def tectonic_forcing(g, dx, P, temp, hum, h_game, parent, d, target, ocean, rim=None, level=1):
    """What a tectonic level adds to its forcing: per-node process parameters from the provinces and bedding at
    this grid's resolution, and a climate that follows the surface.

    A parent that kept a snapshot (its state when this level's run begins) drives this level by the same uplift
    history from there: the level starts from the snapshot, its rock rises at the provinces' rate for the rest of
    the history, and its fixed nodes (sea, a window's rim) follow the parent from the snapshot to its end. Nothing
    pulls the surface towards the parent's heights: a coupling that restores whatever the level erodes is an uplift
    equal to the erosion, which cuts every region (basins too) down to threshold slopes. The rock frame continues
    the parent's (its uplift up to the snapshot). A parent without a snapshot (older tectonic levels) leaves the
    level coupled to it as before.

    Returns (Forcing fields, info): info["init_target"] is the surface to start from, info["t_frac0"] where this
    level's run begins in the planet's history (for its meta and its own child)."""
    prov = tectonics.provinces(g.xyz, dx)
    out = {"rock_params": tectonics.Rock(prov, g.xyz, dx, P.K, P.sc, P.D, P.G, tectonics.LATERAL),
           "runoff_fn": climate.relief_climate(temp, hum, h_game)}
    meta = json.load(open(os.path.join(parent.dir, "meta.json")))
    t_snap = meta.get("snapshot_t_frac")
    # ORACLE_TIE_TO_PARENT=1: the level keeps the provinces' rock and climate but not its own uplift history: it
    # starts from the parent upsampled and is held to the parent's low-pass (sigma) every step, as a parent without a
    # snapshot leaves it, so its ground below the parent's scale is its own and above it the parent's (water stays
    # where the parent put it). For a stored finer level (tools/erosion-oracle/codec).
    if t_snap is None or os.environ.get("ORACLE_TIE_TO_PARENT") == "1":
        out["uplift0"] = parent.sample("uplift_total", d, cubic=False)
        return out, {"init_target": target, "t_frac0": None}
    p0 = meta.get("t_frac0", 0.0)
    g0 = p0 + t_snap * (1.0 - p0)
    snap = clamp_target(parent.sample("h_snap", d, cubic=True), h_game, ocean, rim)
    out["uplift0"] = parent.sample("uplift_snap", d, cubic=False)
    out["uplift_rate"] = lambda tf: tectonics.uplift_rate(prov, g0 + tf * (1.0 - g0))
    out["boundary_fn"] = lambda tf: snap + tf * (target - snap)
    out["snapshot_t_frac"] = child_start_frac(level)
    out["glacier_fn"] = tectonics.GlacierClimate(temp, hum, h_game, g0)
    if meta.get("isostasy") is not None:
        out["isostasy"] = meta["isostasy"]        # the crust floats here as it did in the parent
    if meta.get("ice") is not None:
        # the parent ran ice as a physical layer: so does this level, from the parent's ice where it begins and
        # with the parent's thickness held on its rim (a window) through the run
        from . import ice as icemod
        fixed_ice = ocean | (rim if rim is not None else np.zeros_like(ocean))
        cont = parent.sample("ice_cont", d, cubic=False)
        pice = None
        if os.path.exists(os.path.join(parent.dir, "ice_H_frames.npz")):
            pice = icemod.ParentIce(parent, d, fixed_ice, ocean, g0, g.area)
        icem = icemod.IceModel(g, temp, hum, h_game, fixed_ice.astype(np.uint8), ocean,
                               icemod.IceParams.from_dict(meta["ice"]["params"]), t0=g0, continentality=cont,
                               hfix_fn=pice, H0=None if pice is None else pice.H0, radius=R_PLANET,
                               sea_level=SEA)
        cs = child_start_frac(level)
        if cs is not None:
            icem.frame_from = g0 + cs * (1.0 - g0)
        out["glacier_fn"] = None
        out["ice_model"] = icem
    return out, {"init_target": snap, "t_frac0": g0}


def tectonic_fields(rock_params, h, uplift_total):
    """Fields a tectonic level saves for the game and for review: the hardness of the rock at the surface
    (bedding and caprock in) and the provinces."""
    out = {"rock_hard": rock_params.hardness(h - uplift_total)}
    for k in ("belt", "age", "plateau", "basin", "strata", "swell", "swell_end", "plateau_start", "dome", "dome_start",
              "hills", "ranges", "range_age"):
        out["prov_" + k] = getattr(rock_params.p, k)
    return out


def save_snapshot(out_dir, st, uplift0, meta):
    """A tectonic level's state where its child's run begins (h_snap, uplift_snap), and where that is in its run."""
    if st.snapshot is None:
        return
    np.save(os.path.join(out_dir, "h_snap.npy"), st.snapshot["h"].astype(np.float32))
    np.save(os.path.join(out_dir, "uplift_snap.npy"), (st.snapshot["uplift_sum"] + uplift0).astype(np.float32))
    meta["snapshot_t_frac"] = st.snapshot["t_frac"]


def run_region(parent_dir, region: Region, spec: LevelSpec, game: GameInput, out_dir, steps=None, verbose=True,
               recorder_fn=None):
    """recorder_fn: optional callable(graph, t_frac0) -> labrec.Recorder; its record is saved beside the level."""
    os.makedirs(out_dir, exist_ok=True)
    t0 = time.time()
    parent = open_parent(parent_dir)
    adopted = adopt_parent_forcing(parent_dir)
    g = sphere.tile_graph(region.face, region.N, region.i0, region.j0, region.nx, region.ny, R_PLANET)
    d = g.xyz / R_PLANET
    n = g.n
    dx = face_dx(region.N)
    target = parent.sample("h", d, cubic=True)
    h_game = game.h(d)
    temp = game.t(d)
    hum = game.u(d)
    ocean = child_sea(g, h_game, parent, d)
    rim = np.zeros((region.ny, region.nx), bool)
    rim[[0, -1], :] = True
    rim[:, [0, -1]] = True
    rim = rim.reshape(-1)
    qin, sin, ncross = inflow_from_parent(parent, region)
    entry = entry_rim(region, qin, rim) & ~ocean
    status = (ocean | (rim & ~entry)).astype(np.uint8)
    floor = land_floor(h_game, ocean)
    target = clamp_target(target, h_game, ocean, rim)
    runoff, wb_past = climate.erosion_runoff(temp, hum)
    wb = climate.water_balance(temp, hum)
    rock = fields.rock(g.xyz, dx)
    strength = fields.strength(g.xyz, dx)
    P = spec.params
    if steps is not None:
        P = lem.ProcessParams(**{**P.to_dict(), "steps": steps})
    tect = parent_is_tectonic(parent_dir)
    extra, tinfo = (tectonic_forcing(g, dx, P, temp, hum, h_game, parent, d, target, ocean, rim, spec.level) if tect
                    else ({}, {"init_target": target, "t_frac0": None}))
    init = initial_surface(g, tinfo["init_target"], status, spec, dx, floor)
    proj = region_block_projector(g, region, target, status) if spec.coupling == "block" else None
    F = lem.Forcing(target=target, status=status, runoff=runoff, lake_net=wb_past["lake_net"], rock=rock,
                    inflow=qin, sed_inflow=sin, floor=floor, projector=proj, strength=strength, **extra)
    if verbose:
        print(f"L{spec.level} region {region.nx}x{region.ny} face {region.face} inflows {ncross} "
              f"Q_in {qin.sum() / hydro.YEAR_S:.1f} m3/s, rim cells closed at entries {int(entry.sum())}", flush=True)
    recorder = recorder_fn(g, tinfo["t_frac0"]) if recorder_fn is not None else None
    st = lem.evolve(g, init, F, P, verbose=verbose, recorder=recorder)
    if recorder is not None:
        recorder.save(out_dir)
    # today's hydrology: inflow scaled from erosion climate to today's by the parent's own ratio is not known;
    # use the parent's today discharge where available
    q_today_in = _today_inflow(parent, region)
    hy = hydro.hydrology(g, st.h, status, wb["R"], wb["lake_net"], sea_level=SEA, inflow=q_today_in)
    save = {
        "h": st.h, "target": target, "h_game": h_game, "alluvium": st.alluvium, "uplift": st.uplift,
        "rock": rock, "strength": strength, "temp": temp, "hum": hum, "Q_erosion": st.Q, "qs": st.qs,
        "inflow": qin, "sed_inflow": sin,
        "ocean": ocean.astype(np.uint8), "status": status,
        "uplift_total": st.uplift * P.dt * P.steps + extra.get("uplift0", 0.0),
    }
    if tect:
        save.update(tectonic_fields(extra["rock_params"], st.h, save["uplift_total"]))
    if st.ice is not None:
        save["ice_flux"] = st.ice
    icem = extra.get("ice_model")
    if icem is not None:
        from . import ice as icemod
        icemod.save(icem, out_dir)
    for k, v in save.items():
        np.save(os.path.join(out_dir, k + ".npy"), v.astype(np.float32) if v.dtype == np.float64 else v)
    np.save(os.path.join(out_dir, "receiver_erosion.npy"), st.routing.srcv)
    hydro.save(hy, out_dir)
    meta = {"level": spec.level, "N": region.N, "region": region.to_dict(), "radius": R_PLANET, "sea_level": SEA,
            "tectonic": tect, "tied_to_parent": os.environ.get("ORACLE_TIE_TO_PARENT") == "1",
            "parent": os.path.abspath(parent_dir), "params": P.to_dict(), "coupling": spec.coupling,
            "noise": {"amp": spec.noise_amp, "top": spec.noise_top}, "history": st.history,
            "seconds": time.time() - t0, "hydro": hy["summary"], "inflow_crossings": ncross,
            "rim_closed_at_entries": int(entry.sum()),
            "filled_cells": st.filled_cells, "breached_cells": st.breached_cells, "t_frac0": tinfo["t_frac0"]}
    if icem is not None:
        meta["ice"] = {"params": icem.P.to_dict(), "stats": icem.stats}
    if extra.get("isostasy") is not None:
        meta["isostasy"] = extra["isostasy"]
    if tect:
        save_snapshot(out_dir, st, extra.get("uplift0", 0.0), meta)
        meta["forcing"] = forcing_record(out_dir, adopted)
    with open(os.path.join(out_dir, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    return g, st, hy


def _today_inflow(parent, region):
    """Today's discharge entering the window (m^3/yr), from the parent's today hydrology (Q_m3s, receiver)."""
    idx = parent.nodes_near(region, margin_cells=3)
    rcv = parent.field("receiver")
    Q = parent.field("Q_m3s").astype(np.float64) * hydro.YEAR_S
    idx = idx[rcv[idx] >= 0]
    r = rcv[idx]
    fi_p, fj_p = region.frac_index(parent.xyz[idx] / R_PLANET)
    fi_r, fj_r = region.frac_index(parent.xyz[r] / R_PLANET)

    def inside(fi, fj):
        return (fi >= 0.5) & (fi <= region.nx - 1.5) & (fj >= 0.5) & (fj <= region.ny - 1.5)
    cross = ~inside(fi_p, fj_p) & inside(fi_r, fj_r)
    q = np.zeros(region.nx * region.ny)
    ci = np.clip(np.rint(fi_r[cross]).astype(np.int64), 1, region.nx - 2)
    cj = np.clip(np.rint(fj_r[cross]).astype(np.int64), 1, region.ny - 2)
    np.add.at(q, cj * region.nx + ci, Q[idx[cross]])
    return q
