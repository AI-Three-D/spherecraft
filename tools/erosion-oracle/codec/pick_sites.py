"""Random survey sites per landform class: python pick_sites.py LANDFORM_DIR PER_CLASS SEED OUT.json
A site is an L1 cell whose 9 x 9 neighbourhood (1.8 km) is all of its class; out: [{name, cls, face, i, j, u, v}]."""
import json, sys
import numpy as np
from scipy import ndimage

c = np.load(f"{sys.argv[1]}/landform.npy")
names = json.load(open(f"{sys.argv[1]}/landform.json"))["names"]
per, rng = int(sys.argv[2]), np.random.default_rng(int(sys.argv[3]))
sites = []
for k in range(1, len(names)):
    pure = np.stack([ndimage.minimum_filter((c[f] == k).astype(np.uint8), 9) for f in range(6)]) > 0
    pure[:, :16] = pure[:, -16:] = pure[:, :, :16] = pure[:, :, -16:] = False   # away from face edges
    idx = np.flatnonzero(pure)
    for n, q in enumerate(rng.choice(idx, size=min(per, idx.size), replace=False)):
        f, j, i = np.unravel_index(q, c.shape)
        sites.append(dict(name=f"{names[k]}{n}", cls=names[k], face=int(f), i=int(i), j=int(j),
                          u=(i + 0.5) / 1024, v=(j + 0.5) / 1024))
json.dump(sites, open(sys.argv[4], "w"), indent=0)
print(len(sites), "sites")
