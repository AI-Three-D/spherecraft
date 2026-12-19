"""Classical baselines for storing the detail below L1 (res = L2 - L1 upsampled), land only.

  python classical.py WINDOW_ROOT OUT.json

Variants (rate: bits per land cell; error on land, metres):
  med-q:   uniform quantisation (step q), MED (LOCO-I) prediction of the integers, entropy coded with 16 contexts of the
           local activity (ideal adaptive coder; LZMA of the same symbols as a real-coder check)
  d100-q:  the same at 100 m (2 x 2 block means), cubic upsampling back to 50 m (what an L1.5 level stores)
  dct-Q:   8 x 8 DCT, uniform quantisation of the coefficients (step Q), entropy per coefficient index
Sea cells are zeroed before coding (they cost about nothing)."""
import json, lzma, sys
import numpy as np
from scipy import ndimage
from scipy.fft import dctn, idctn

sys.path.insert(0, __file__.rsplit("/", 1)[0])
import data as D


def entropy_bits(sym):
    _, c = np.unique(sym, return_counts=True)
    p = c / c.sum()
    return float(-(c * np.log2(p)).sum())


def med_residual(q):
    a = np.zeros_like(q); a[:, 1:] = q[:, :-1]          # west
    b = np.zeros_like(q); b[1:, :] = q[:-1, :]          # north
    c = np.zeros_like(q); c[1:, 1:] = q[:-1, :-1]       # north-west
    mx, mn = np.maximum(a, b), np.minimum(a, b)
    pred = np.where(c >= mx, mn, np.where(c <= mn, mx, a + b - c))
    act = np.abs(a - c) + np.abs(b - c) + np.abs(a - b)
    return q - pred, act


def code_int(q):
    e, act = med_residual(q)
    ctx = np.minimum(np.floor(np.log2(1 + act)).astype(int), 15)
    bits = sum(entropy_bits(e[ctx == k]) for k in np.unique(ctx))
    lz = len(lzma.compress(e.astype(np.int16).tobytes(), preset=9 | lzma.PRESET_EXTREME)) * 8
    return bits, lz


def err_stats(e, land):
    a = np.abs(e[land])
    return dict(rms=float(np.sqrt((a ** 2).mean())), p99=float(np.percentile(a, 99)), max=float(a.max()))


SAVE = __import__("os").environ.get("SAVE_PRED")   # dir: decoded res of each variant, SAVE/VARIANT/NAME.npy


def save(win, key, rec):
    if SAVE:
        import os
        os.makedirs(f"{SAVE}/{key}", exist_ok=True)
        np.save(f"{SAVE}/{key}/{win['name']}.npy", rec.astype(np.float32))


PRED_SUB = __import__("os").environ.get("PRED_SUB")   # dir of NAME.npy: a predictor's res (e.g. train.py sr), coded is the rest


def run(win):
    r = np.where(win["land"], win["res"], 0.0).astype(np.float64)
    pred = np.load(f"{PRED_SUB}/{win['name']}.npy").astype(np.float64) if PRED_SUB else 0.0
    if PRED_SUB:
        r = np.where(win["land"], r - pred, 0.0)
    land = win["land"]
    nl = int(land.sum())
    out = {}
    for q in (0.25, 0.5, 1.0, 2.0, 4.0):
        qi = np.round(r / q).astype(np.int64)
        bits, lz = code_int(qi)
        out[f"med-{q}"] = dict(bits=bits / nl, lzma_bits=lz / nl, **err_stats(qi * q - r, land))
        save(win, f"med-{q}", qi * q + pred)
    # 100 m: block means, coded, cubic back up
    k = r.shape[0] // 2
    r2 = r.reshape(k, 2, k, 2).mean((1, 3))
    for q in (0.5, 1.0, 2.0, 4.0):
        qi = np.round(r2 / q).astype(np.int64)
        bits, lz = code_int(qi)
        up = ndimage.zoom(qi * q, 2, order=3, mode="nearest")
        out[f"d100-{q}"] = dict(bits=bits / nl, lzma_bits=lz / nl, **err_stats(up - r, land))
        save(win, f"d100-{q}", up + pred)
    # 8 x 8 DCT
    b = r.reshape(k // 4, 8, k // 4, 8).transpose(0, 2, 1, 3)
    C = dctn(b, axes=(2, 3), norm="ortho")
    blk_land = land.reshape(k // 4, 8, k // 4, 8).any((1, 3))
    for Q in (1.0, 2.0, 4.0, 8.0):
        qc = np.round(C / Q)
        bits = sum(entropy_bits(qc[blk_land][:, u, v]) for u in range(8) for v in range(8))
        rec = idctn(qc * Q, axes=(2, 3), norm="ortho").transpose(0, 2, 1, 3).reshape(r.shape)
        out[f"dct-{Q}"] = dict(bits=bits / nl, **err_stats(rec - r, land))
        save(win, f"dct-{Q}", rec + pred)
    return out


if __name__ == "__main__":
    lf = np.load(f"{D.DATA}/codec-2026-12-19/landform.npy")
    res = {}
    for d in D.windows(sys.argv[1]):
        w = D.load_window(d, lf)
        if PRED_SUB and not __import__("os").path.exists(f"{PRED_SUB}/{w['name']}.npy"):
            continue
        res[w["name"]] = dict(tied=w["tied"], land=float(w["land"].mean()), res_std=float(w["res"][w["land"]].std()),
                              variants=run(w))
        print(w["name"], round(res[w["name"]]["res_std"], 1), {k: round(v["bits"], 2) for k, v in res[w["name"]]["variants"].items()}, flush=True)
    json.dump(res, open(sys.argv[2], "w"), indent=1)
