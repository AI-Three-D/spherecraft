"""Water solved on two grounds of one fine window (water_lab.py water.npz), cell by cell:
python water_compare.py REF_DIR DIR [DIR ...]: wet-mask IoU, lake-level differences where both are wet, channel
(Q > 0.25 m3/s) IoU within 1 cell (6 m) and within 3 cells, and bodies over 400 m2 (20 x 20 m) in each."""
import sys
import numpy as np
from scipy import ndimage


def load(d):
    z = np.load(f"{d}/water.npz")
    return {k: z[k] for k in z.files}


def body_count(depth, min_m2, cell2):
    lab, n = ndimage.label(depth > 0.05)
    if n == 0:
        return 0, 0
    a = np.bincount(lab.ravel())[1:] * cell2
    return int((a >= min_m2).sum()), int((a < min_m2).sum())


ref = load(sys.argv[1])
print("keys", sorted(ref))
for d in sys.argv[2:]:
    w = load(d)
    out = {}
    for name, z in (("ref", ref), ("cmp", w)):
        out[name + "_bodies_ge400m2/lt400"] = body_count(z["depth"], 400, 6.28 ** 2)
    a, b = ref["depth"] > 0.05, w["depth"] > 0.05
    out["wet_iou"] = round(float((a & b).sum() / max(1, (a | b).sum())), 3)
    both = a & b
    out["level_diff_p50/p99_m"] = [round(float(np.percentile(np.abs(ref["level"] - w["level"])[both], q)), 2) for q in (50, 99)] if both.any() else None
    qa, qb = ref["q"] > 0.25, w["q"] > 0.25
    for k in (1, 3):
        da, db = ndimage.binary_dilation(qa, iterations=k), ndimage.binary_dilation(qb, iterations=k)
        out[f"channel_match_{k}cell"] = round(float(((qa & db).sum() + (qb & da).sum()) / max(1, qa.sum() + qb.sum())), 3)
    print(d.split("/")[-1], out)
