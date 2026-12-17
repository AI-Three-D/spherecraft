# Per window: province shares and the slope / relief of each province's land (core, land only).
import sys, glob, json, numpy as np
from scipy import ndimage
root = sys.argv[1]
for L in sorted(glob.glob(root + '/*/*/L1')):
    site = L.split('/')[-3]; m = json.load(open(L + '/meta.json')); reg = m['region']; cell = np.pi / 2 * m['radius'] / reg['N']
    sh = (reg['ny'], reg['nx']); g = lambda n: np.load(L + '/' + n).reshape(sh)
    h = g('h.npy').astype(float); oc = g('ocean.npy')
    gy, gx = np.gradient(h); slope = np.hypot(gx, gy) / cell
    w = int(round(4000 / cell)) | 1; rel = ndimage.maximum_filter(h, size=w) - ndimage.minimum_filter(h, size=w)
    hs = reg['halo']; sl = (slice(hs, -hs), slice(hs, -hs)); land = ((oc == 0) & (h > m['sea_level']))[sl]
    P = {}
    for k in ('belt', 'ranges', 'plateau', 'basin', 'swell', 'hills'):
        try: P[k] = g('prov_' + k + '.npy')[sl]
        except FileNotFoundError: P[k] = None
    out = []
    for k, a in P.items():
        if a is None: out.append(f'{k} -'); continue
        sel = land & (a > 0.3)
        out.append(f"{k} {sel.mean()*100:3.0f}%" + (f" s{np.median(slope[sl][sel])*100:3.0f}" if sel.sum() > 50 else ''))
    other = land.copy()
    for k in ('belt', 'ranges', 'plateau', 'basin'):
        if P[k] is not None: other &= P[k] <= 0.3
    out.append(f"between {other.mean()*100:3.0f}% s{np.median(slope[sl][other])*100:3.0f} rel{np.median(rel[sl][other]):4.0f}")
    print(f"{site:9s} " + ' | '.join(out))
