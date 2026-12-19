"""Training / evaluation data for a stored level below L1: oracle L2 windows (50 m cells, N 4096) against their L1
parent, with the conditioning the game has at runtime (from the atlas: L1's ground and its rock fields).

A window (run_site.py --levels 2, tied or tectonic) gives, on its core (halo cut off):
  res   = h - base            the detail to store (m); base = the L1 parent upsampled (cubic, target.npy)
  base  = target.npy          (m)
  land  = not ocean (bool)
  cond  = channels the decoder may read, all derivable from the atlas at runtime:
          0 base / 1000, 1-2 base gradient (m/m, x and y), 3 base Laplacian (x 50 m), 4 L1 hardness, 5 L1 local
          relief position (-1 valley .. +1 crest over 1 km), 6 log10(1 + L1 relief std over 1 km) / 3
  cls   = landform class (landforms.py) of each cell, from L1 (nearest)
"""
import glob, json, os
import numpy as np
from scipy import ndimage

DATA = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../../../spherecraft-erosion-data/oracle"))
L1_DIR = f"{DATA}/l1-t18k"
COND_NAMES = ["base", "gx", "gy", "lap", "hard", "position", "relief"]
CELL_M = np.pi / 2 * 131072 / 4096

_L1 = {}


def l1(name):
    if name not in _L1:
        _L1[name] = np.load(f"{L1_DIR}/{name}.npy").reshape(6, 1024, 1024)
    return _L1[name]


def l1_position():
    """L1 relative position over 1 km windows: (h - mean) / (2 std), clipped to -1..1."""
    if "position" not in _L1:
        h = l1("h").astype(np.float64)
        pos = np.zeros(h.shape, np.float32)
        rel = np.zeros(h.shape, np.float32)
        for f in range(6):
            m = ndimage.uniform_filter(h[f], 5, mode="nearest")
            s = np.sqrt(np.maximum(ndimage.uniform_filter(h[f] ** 2, 5, mode="nearest") - m * m, 0))
            pos[f] = np.clip((h[f] - m) / (2 * s + 1.0), -1, 1)
            rel[f] = s
        _L1["position"], _L1["relief"] = pos, rel
    return _L1["position"], _L1["relief"]


def sample_l1(field, face, I, J, order=1):
    """L1 face field at L2 cell indices (I columns, J rows of N 4096)."""
    x = (I + 0.5) / 4 - 0.5
    y = (J + 0.5) / 4 - 0.5
    return ndimage.map_coordinates(field[face], [y, x], order=order, mode="nearest")


def load_window(d, landform=None, full=False):
    """full: the whole window, halo included (for cross-fading neighbours), else its core."""
    meta = json.load(open(f"{d}/meta.json"))
    r = meta["region"]
    n, hal = r["nx"], r["halo"]
    ld = lambda k: np.load(f"{d}/{k}.npy").reshape(n, n)
    if full:
        hal = 0
    c = slice(hal, n - hal)
    h, base = ld("h")[c, c].astype(np.float32), ld("target")[c, c].astype(np.float32)
    land = ld("ocean")[c, c] == 0
    k = n - 2 * hal
    J, I = np.mgrid[r["j0"] + hal:r["j0"] + hal + k, r["i0"] + hal:r["i0"] + hal + k]
    gy, gx = np.gradient(base, CELL_M)
    lap = ndimage.laplace(base) / CELL_M
    pos, rel = l1_position()
    hard = sample_l1(l1("rock_hard"), r["face"], I, J)
    cond = np.stack([base / 1000, gx, gy, lap, hard, sample_l1(pos, r["face"], I, J),
                     np.log10(1 + sample_l1(rel, r["face"], I, J)) / 3]).astype(np.float32)
    out = dict(res=h - base, base=base, land=land, cond=cond, face=r["face"], i0=r["i0"] + hal, j0=r["j0"] + hal,
               tied=bool(meta.get("tied_to_parent", False)), name=os.path.basename(os.path.dirname(d)))
    if landform is not None:
        out["cls"] = landform[r["face"], (J // 4).clip(0, 1023), (I // 4).clip(0, 1023)]
    return out


def windows(root):
    """Finished L2 windows under root (a run still going has no meta.json yet)."""
    return sorted(d for d in glob.glob(f"{root}/sites/*/L2") if os.path.exists(f"{d}/meta.json") and os.path.exists(f"{d}/h.npy"))
