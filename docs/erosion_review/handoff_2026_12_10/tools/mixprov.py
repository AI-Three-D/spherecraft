# Landform mix of ice-free land by province (L1): where does the relief come from?
import sys, json, numpy as np
from scipy import ndimage
d = sys.argv[1]
m = json.load(open(d + '/meta.json')); N = m['N']; R = m['radius']
f = lambda n: np.load(d + '/' + n).reshape(6, N, N)
h, ocean, ice = f('h.npy'), f('ocean.npy'), f('ice_flux.npy')
cell = np.pi / 2 * R / N; w = max(3, int(round(4000 / cell)) | 1)
land = (ocean == 0) & (h > m['sea_level']) & (ice < 1e3)
rel = ndimage.maximum_filter(h, size=(1, w, w)) - ndimage.minimum_filter(h, size=(1, w, w))
import os
P = {k: (f('prov_' + k + '.npy') if os.path.exists(d + '/prov_' + k + '.npy') else np.zeros((6, N, N))) for k in ('belt', 'ranges', 'hills', 'plateau', 'basin', 'swell', 'dome')}
bins = [(0, 50), (50, 350), (350, 700), (700, 1200), (1200, 1e9)]
def row(name, sel):
    s = sel & land; r = rel[s]
    if s.sum() == 0: return
    print(f"{name:26s} {s.sum()/land.sum()*100:5.1f}% of land | " + ' '.join(f"{((r >= a) & (r < b)).mean()*100:5.1f}" for a, b in bins) + f" | relief p50 {np.median(r):.0f} m")
print(' ' * 46 + 'plain rolling hilly lowmtn mtn')
row('belt > 0.3', P['belt'] > 0.3)
row('ranges > 0.3', (P['belt'] <= 0.3) & (P['ranges'] > 0.3))
other = (P['belt'] <= 0.3) & (P['ranges'] <= 0.3)
row('plateau > 0.3', other & (P['plateau'] > 0.3))
row('basin > 0.3', other & (P['basin'] > 0.3))
rest = other & (P['plateau'] <= 0.3) & (P['basin'] <= 0.3)
for lo, hi in ((0, 0.2), (0.2, 0.5), (0.5, 0.8), (0.8, 1.01)):
    row(f'hills {lo}-{hi}', rest & (P['hills'] >= lo) & (P['hills'] < hi))
row('swell > 0.3 (rest)', rest & (P['swell'] > 0.3))
row('all land', np.ones_like(land))
gy, gx = np.gradient(h, axis=(1, 2)); slope = np.hypot(gx, gy) / cell
print('slope p50 by province: belt', round(float(np.median(slope[land & (P['belt'] > 0.3)])) * 100, 1),
      '| swell rest', round(float(np.median(slope[land & rest & (P['swell'] > 0.3)])) * 100, 1),
      '| no swell rest', round(float(np.median(slope[land & rest & (P['swell'] <= 0.3)])) * 100, 1),
      '| all', round(float(np.median(slope[land])) * 100, 1))
