# Landform mix of the ice-free land: relief (max - min) in a ~4 km window, and slope < 4 %.
import sys, json, numpy as np
from scipy import ndimage
for d in sys.argv[1:]:
    m = json.load(open(d + '/meta.json')); N = m['N']; R = m['radius']
    f = lambda n: np.load(d + '/' + n).reshape(6, N, N)
    h, ocean, ice = f('h.npy'), f('ocean.npy'), f('ice_flux.npy')
    cell = np.pi / 2 * R / N; w = max(3, int(round(4000 / cell)) | 1)
    land = (ocean == 0) & (h > m['sea_level']) & (ice < 1e3)
    rel = ndimage.maximum_filter(h, size=(1, w, w)) - ndimage.minimum_filter(h, size=(1, w, w))
    gy, gx = np.gradient(h, axis=(1, 2)); slope = np.hypot(gx, gy) / cell
    L = land.sum(); r = rel[land]
    bins = [(0, 50, 'plain'), (50, 350, 'rolling'), (350, 700, 'hilly'), (700, 1200, 'low mtn'), (1200, 1e9, 'mountain')]
    print(f"{d.split('/')[-1]:14s} " + ' '.join(f"{n} {((r >= a) & (r < b)).mean()*100:4.1f}%" for a, b, n in bins)
          + f" | slope<4% {(slope[land] < 0.04).mean()*100:.1f}%")
