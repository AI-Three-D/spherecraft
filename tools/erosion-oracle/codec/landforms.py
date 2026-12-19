"""Landform class of every L1 cell (6 x 1024 x 1024), for site picking and the error breakdown.

  python landforms.py L1_DIR OUT_DIR

Classes (first that applies): 0 ocean, 1 coast (land within 3 km of the sea), 2 plateau (prov_plateau > 0.5),
3 glaciated (ice_flux > 1e4: ground that carried flowing ice), 4 dome (prov_dome > 0.5: a late upland; the oracle has
no volcanism, this is the nearest), 5 alpine (local relief std over 2 km > 200 m), 6 hilly (50-200 m), 7 gentle.
Writes OUT_DIR/landform.npy (uint8) and landform.json (names, shares of land)."""
import json, sys
import numpy as np
from scipy import ndimage

NAMES = ["ocean", "coast", "plateau", "glaciated", "dome", "alpine", "hilly", "gentle"]


def classify(d):
    L = lambda n: np.load(f"{d}/{n}.npy").reshape(6, 1024, 1024)
    h, ocean = L("h"), L("ocean") > 0
    out = np.zeros(h.shape, np.uint8)
    for f in range(6):
        sea_d = ndimage.distance_transform_edt(~ocean[f]) * (np.pi / 2 * 131072 / 1024)
        m = ndimage.uniform_filter(h[f].astype(np.float64), 11, mode="nearest")
        s = np.sqrt(np.maximum(ndimage.uniform_filter(h[f].astype(np.float64) ** 2, 11, mode="nearest") - m * m, 0))
        c = np.full(h[f].shape, 7, np.uint8)
        c[s > 50] = 6
        c[s > 200] = 5
        c[L("prov_dome")[f] > 0.5] = 4
        c[L("ice_flux")[f] > 1e4] = 3
        c[L("prov_plateau")[f] > 0.5] = 2
        c[sea_d < 3000] = 1
        c[ocean[f]] = 0
        out[f] = c
    return out


if __name__ == "__main__":
    c = classify(sys.argv[1])
    np.save(f"{sys.argv[2]}/landform.npy", c)
    land = c > 0
    shares = {n: round(float((c[land] == k).mean()), 4) for k, n in enumerate(NAMES) if k}
    json.dump({"names": NAMES, "land_share": round(float(land.mean()), 4), "shares_of_land": shares},
              open(f"{sys.argv[2]}/landform.json", "w"), indent=1)
    print(json.dumps(shares))
