# How wide the flat land is: for every flat cell (slope < 2 %), the distance to the nearest ground that is not flat
# (or sea). Twice that is the widest flat disc it sits in. The owner's limit: flats at most 10-15 km across.
import os, sys, json, numpy as np
from scipy import ndimage
def measure(d):
    m = json.load(open(d + '/meta.json')); N = m['N']; R = m['radius']
    f = lambda n: np.load(d + '/' + n).reshape(6, N, N)
    h, ocean, ice = f('h.npy'), f('ocean.npy'), f('ice_flux.npy')
    cell = np.pi / 2 * R / N
    land = (ocean == 0) & (h > m['sea_level'])
    free = land & (ice < 1e3)
    hs = ndimage.uniform_filter(h, size=(1, 3, 3)) if N >= 512 else h
    gy, gx = np.gradient(hs, axis=(1, 2)); slope = np.hypot(gx, gy) / cell
    flat = land & (slope < float(__import__("os").environ.get("FLAT", "0.02")))
    # a channel or a single cell of slope does not break a plain
    k = max(1, int(round(400.0 / cell)))
    flat = np.stack([ndimage.binary_closing(flat[i], iterations=k) & land[i] for i in range(6)])
    edt = np.stack([ndimage.distance_transform_edt(flat[i]) for i in range(6)]) * cell / 1000.0   # km
    # warm land (the owner's 10-15 km limit) and cold land (bigger flats allowed, as under an ice sheet)
    temp = f('temp.npy')
    if os.environ.get('WARM') == '1': free = free & (temp >= 0.0)
    if os.environ.get('WARM') == '0': free = free & (temp < 0.0)
    L = free.sum()
    out = {'land_km2': int(L * cell * cell / 1e6), 'flat': round(float((flat & free).sum() / L), 3)}
    for dkm in (5, 10, 15, 20, 30):
        out[f'>{dkm}km'] = round(float(((edt > dkm / 2) & free).sum() / L), 4)
    out['widest_km'] = round(float(2 * edt[free].max()), 1)
    # widest discs and where they are
    top = []
    e = np.where(free, edt, 0).copy()
    for _ in range(6):
        idx = np.unravel_index(np.argmax(e), e.shape)
        if e[idx] <= 0: break
        fc, j, i = idx; x = (i + 0.5) / N * 2 - 1; y = (j + 0.5) / N * 2 - 1
        v = np.array([(1, y, -x), (-1, y, x), (x, 1, -y), (x, -1, y), (x, y, 1), (-x, y, -1)][fc], float)
        v = v / np.linalg.norm(v) * R
        top.append(f"{2*e[idx]:.0f}km@({v[0]:.0f},{v[1]:.0f},{v[2]:.0f}) lat {np.degrees(np.arcsin(v[1]/R)):.0f} h {h[idx]:.0f}")
        r = int(e[idx] * 1000 / cell) * 3 + 3
        e[fc, max(0, j - r):j + r, max(0, i - r):i + r] = 0
    return out, top
for d in sys.argv[1:]:
    out, top = measure(d)
    print(d.split('/')[-1], json.dumps(out)); print('   ', '; '.join(top))
