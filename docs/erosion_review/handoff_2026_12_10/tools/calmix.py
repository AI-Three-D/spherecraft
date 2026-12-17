# Landform mix of the L1 windows' cores (land only): relief (max - min within ~4 km) classes, slope, and the widest flat disc.
# calmix.py ROOT [FULL_L1]: ROOT holds one folder per site (run_site output); FULL_L1, if given, is measured in the same cells.
import sys, glob, json, numpy as np
from scipy import ndimage
root = sys.argv[1]; full = sys.argv[2] if len(sys.argv) > 2 else None
bins = [(0, 50), (50, 350), (350, 700), (700, 1200), (1200, 1e9)]
F = None
if full:
    fm = json.load(open(full + '/meta.json')); FN = fm['N']
    F = (np.load(full + '/h.npy').reshape(6, FN, FN), np.load(full + '/ocean.npy').reshape(6, FN, FN))
def stats(h, oc, sea, cell, halo):
    w = int(round(4000 / cell)) | 1
    rel = ndimage.maximum_filter(h, size=w) - ndimage.minimum_filter(h, size=w)
    gy, gx = np.gradient(h); slope = np.hypot(gx, gy) / cell
    sl = (slice(halo, -halo), slice(halo, -halo))
    land = ((oc == 0) & (h > sea))[sl]
    flat = (slope < 0.04) & (oc == 0) & (h > sea)
    k = max(1, int(round(400.0 / cell)))
    flat = ndimage.binary_closing(flat, iterations=k) & (oc == 0) & (h > sea)
    edt = ndimage.distance_transform_edt(flat) * cell / 1000.0
    r = rel[sl][land]; s = slope[sl][land]
    return land.mean(), [((r >= a) & (r < b)).mean() * 100 for a, b in bins], np.median(s) * 100, 2 * edt[sl][land].max() if land.any() else 0
tot = []; totf = []
print(f"{'site':10s} land | plain rolling hilly lowmtn mtn | slope50 | widest flat km")
for L in sorted(glob.glob(root + '/*/*/L1')):
    site = L.split('/')[-3]
    m = json.load(open(L + '/meta.json')); reg = m['region']; cell = np.pi / 2 * m['radius'] / reg['N']
    h = np.load(L + '/h.npy').astype(float).reshape(reg['ny'], reg['nx']); oc = np.load(L + '/ocean.npy').reshape(reg['ny'], reg['nx'])
    lf, mix, s50, wf = stats(h, oc, m['sea_level'], cell, reg['halo'])
    tot.append((lf, mix, s50, wf))
    line = f"{site:10s} {lf*100:3.0f}% | " + ' '.join(f"{x:5.1f}" for x in mix) + f" | {s50:5.1f}% | {wf:5.1f}"
    if F is not None:
        sl = (reg['face'], slice(reg['j0'], reg['j0'] + reg['ny']), slice(reg['i0'], reg['i0'] + reg['nx']))
        lf2, mix2, s502, wf2 = stats(F[0][sl].astype(float), F[1][sl], m['sea_level'], cell, reg['halo'])
        totf.append((lf2, mix2, s502, wf2))
        line += f"   || full: " + ' '.join(f"{x:5.1f}" for x in mix2) + f" | {s502:5.1f}% | {wf2:5.1f}"
    print(line)
def mean(T):
    w = np.array([t[0] for t in T]); mix = np.average(np.array([t[1] for t in T]), axis=0, weights=w)
    return ' '.join(f"{x:5.1f}" for x in mix) + f" | {np.average([t[2] for t in T], weights=w):5.1f}% | max {max(t[3] for t in T):5.1f}"
print(f"{'MEAN':10s}      | " + mean(tot) + (f"   || full: " + mean(totf) if totf else ''))
