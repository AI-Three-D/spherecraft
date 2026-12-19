"""Landmarks: the few landform features that become big carved features in the game, from the placement records.

  python landmarks.py FEATURES_JSON OUT_JSON [SPACING_KM=15] [APART_KM=4]

Big carved features are used sparingly (owner, 2026-12-20): one now and then, the most striking of their kind, never
two close together. Each record gets a score of its own kind and its rank in that kind (the share of its kind it
beats); records under the median of their kind are never landmarks. Each kind is taken best first, each record at
least SPACING_KM from every one of its kind taken (great circle): kinds with many records do not crowd out the rare
ones. Then any two landmarks closer than APART_KM: the lower ranked one is dropped. None on glaciated ground (the L1
source's ice flux over 1e4 at the record's centre, as placement.py's hanging valleys): rock cliffs and steps in ice
read as dark strokes (docs/erosion_review/FEATURE_LIMITS_LOG.md L15).

Scores:
  gorge      relief x hardness x length: depthM / 200 * (1 + max(hardness, 0)) * sqrt(min(lengthM, 4000) / 1000)
  cliff      placement.py's score (contrast x steepness x length in km)
  waterfall  dropM / 20 * qM3s^0.25 * contrast

Writes OUT_JSON: { spacingKm, counts, landmarks: [{ kind, index, score, rank, record }] } (index into the records of
its kind), and prints how many there would be at other spacings.
"""
import json, os, sys
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from oracle import sphere  # noqa: E402

src, out = sys.argv[1], sys.argv[2]
spacing_km = float(sys.argv[3]) if len(sys.argv) > 3 else 15.0
apart_km = float(sys.argv[4]) if len(sys.argv) > 4 else 4.0
R = 131072.0
d = json.load(open(src))
N = 1024
ice = np.load(os.path.join(d["source"], "ice_flux.npy"))


def iced(c):
    f, x, y = sphere.dir_to_face_xy(np.asarray(c, np.float64)[None])
    i = int(np.clip(np.floor((x[0] + 1) / 2 * N), 0, N - 1)), int(np.clip(np.floor((y[0] + 1) / 2 * N), 0, N - 1))
    return ice[int(f[0]) * N * N + i[1] * N + i[0]] > 1e4


def gorge_score(r):
    return r["depthM"] / 200 * (1 + max(r["hardness"], 0)) * np.sqrt(min(r["lengthM"], 4000) / 1000)


def waterfall_score(r):
    return r["dropM"] / 20 * r["qM3s"] ** 0.25 * r["contrast"]


def centre(kind, r):
    if kind == "gorges":
        p = np.array(r["pts"], float)
        c = p[len(p) // 2]
    else:
        c = np.array(r["centre"] if kind == "cliffs" else r["dir"], float)
    return c / np.linalg.norm(c)


cands = []
for kind, score in (("gorges", gorge_score), ("cliffs", lambda r: r["score"]), ("waterfalls", waterfall_score)):
    recs = d[kind]
    s = np.array([score(r) for r in recs])
    rank = (np.argsort(np.argsort(s)) + 0.5) / len(s)
    for i, r in enumerate(recs):
        if rank[i] >= 0.5 and not iced(centre(kind, r)):
            cands.append(dict(kind=kind[:-1], index=i, score=round(float(s[i]), 3), rank=round(float(rank[i]), 3), dir=centre(kind, r)))
cands.sort(key=lambda c: -c["rank"])
dirs = np.array([c["dir"] for c in cands])


def select(km):
    cos_min, cos_apart = np.cos(km * 1000 / R), np.cos(apart_km * 1000 / R)
    taken = []
    for k, c in enumerate(cands):
        same = [j for j in taken if cands[j]["kind"] == c["kind"]]
        if same and (dirs[same] @ c["dir"]).max() > cos_min:
            continue
        taken.append(k)
    kept = []
    for k in taken:                      # best first: a lower ranked neighbour goes
        if kept and (dirs[kept] @ cands[k]["dir"]).max() > cos_apart:
            continue
        kept.append(k)
    return kept


for km in (5, 10, 15, 20, 30):
    t = select(km)
    kinds = {k: sum(cands[j]["kind"] == k for j in t) for k in ("gorge", "cliff", "waterfall")}
    print(f"spacing {km:>3} km: {len(t):>4} landmarks {kinds}")

taken = select(spacing_km)
names = {"gorge": "gorges", "cliff": "cliffs", "waterfall": "waterfalls"}
landmarks = [dict(kind=cands[j]["kind"], index=cands[j]["index"], score=cands[j]["score"], rank=cands[j]["rank"],
                  record=d[names[cands[j]["kind"]]][cands[j]["index"]]) for j in taken]
counts = {k: sum(l["kind"] == k for l in landmarks) for k in ("gorge", "cliff", "waterfall")}
json.dump(dict(source=src, spacingKm=spacing_km, apartKm=apart_km, criteria=__doc__, counts=counts, landmarks=landmarks), open(out, "w"))
print("wrote", len(landmarks), counts, "->", out)
