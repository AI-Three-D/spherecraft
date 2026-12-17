# Relief (max - min within ~4 km) and slope around a site, and where the planet's land sits against it.
import sys, json, numpy as np
from scipy import ndimage
d, x, y, z, rad = sys.argv[1], *map(float, sys.argv[2:5]), float(sys.argv[5]) if len(sys.argv) > 5 else 4000.0
m = json.load(open(d + '/meta.json')); N = m['N']; R = m['radius']
f = lambda n: np.load(d + '/' + n).reshape(6, N, N)
h, ocean, ice = f('h.npy'), f('ocean.npy'), f('ice_flux.npy')
cell = np.pi / 2 * R / N; w = max(3, int(round(4000 / cell)) | 1)
land = (ocean == 0) & (h > m['sea_level']) & (ice < 1e3)
rel = ndimage.maximum_filter(h, size=(1, w, w)) - ndimage.minimum_filter(h, size=(1, w, w))
gy, gx = np.gradient(h, axis=(1, 2)); slope = np.hypot(gx, gy) / cell
p = np.array([x, y, z]); a = np.argmax(np.abs(p)); s = np.sign(p[a])
fc = {(0, 1): 0, (0, -1): 1, (1, 1): 2, (1, -1): 3, (2, 1): 4, (2, -1): 5}[(a, int(s))]
q = p / abs(p[a])
X, Y = {0: (-q[2], q[1]), 1: (q[2], q[1]), 2: (q[0], -q[2]), 3: (q[0], q[2]), 4: (q[0], q[1]), 5: (-q[0], q[1])}[fc]
i = int((X + 1) / 2 * N); j = int((Y + 1) / 2 * N); r = int(rad / cell)
sl = (fc, slice(max(0, j - r), j + r + 1), slice(max(0, i - r), i + r + 1))
L = land[sl]
print(f"{d.split('/')[-1]} site face {fc} ({j},{i}) h {h[fc,j,i]:.0f}: relief p50 {np.median(rel[sl][L]):.0f} m (p10 {np.percentile(rel[sl][L],10):.0f}, p90 {np.percentile(rel[sl][L],90):.0f}); slope p50 {np.median(slope[sl][L])*100:.1f}% p90 {np.percentile(slope[sl][L],90)*100:.1f}%")
print(f"   share of planet land with relief <= this site's p50: {(rel[land] <= np.median(rel[sl][L])).mean()*100:.0f}%; slope p50 of planet land {np.median(slope[land])*100:.1f}%")
