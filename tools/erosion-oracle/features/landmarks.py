"""Landmarks: the few landform features that become big carved features in the game, from the placement records.

  python landmarks.py FEATURES_JSON OUT_JSON [SPACING_KM=15] [APART_KM=4]

Big carved features are used sparingly (owner, 2026-12-20): one now and then, the most striking of their kind, never
two close together. Each record gets a score of its own kind and its rank in that kind (the share of its kind it
beats); records under the median of their kind are never landmarks. Each kind is taken best first, each record at
least SPACING_KM from every one of its kind taken (great circle): kinds with many records do not crowd out the rare
ones. Then any two landmarks closer than APART_KM: the lower ranked one is dropped. None on glaciated ground (the L1
source's ice flux over 1e4 at the record's centre, as placement.py's hanging valleys), nor on cold land (mean temperature
under -2 C; rifts 4 C): rock cliffs and steps in ice and snow read as dark strokes (docs/erosion_review/FEATURE_LIMITS_LOG.md L15).

Rifts (owner, 2026-12-20: a peculiar rift on a plain, a basin with vertical edges in flat country): from the L1 source
itself, flat land (under 40 m of relief within about 1 km), no ice, no river (Q under 1), RIFT_SPACING_KM apart, taken
in a hashed order; the game cuts a chasm there (core/world/carve/landmarks.js riftSpec).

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
# Cold land: snow in the game, against which carved rock reads badly until carved faces take the land's cover (L15).
temp = np.load(os.path.join(d["source"], "temp.npy"))
MIN_TEMP, MIN_TEMP_RIFT = -2.0, 4.0
# Slot gorges and rifts belong to dry layered country (owner, 2026-12-20: out of place in green or snowy land; a desert
# of sandstone, Arches-like): humidity under 0.4, warm, layered strata or a plateau's caprock.
hum = np.load(os.path.join(d["source"], "hum.npy"))
strata = np.load(os.path.join(d["source"], "prov_strata.npy"))
plateau1 = np.load(os.path.join(d["source"], "prov_plateau.npy"))
desert = (hum < 0.4) & (temp > 4) & ((strata > 0.3) | (plateau1 > 0.3))


def cell_of(c):
    f, x, y = sphere.dir_to_face_xy(np.asarray(c, np.float64)[None])
    i = int(np.clip(np.floor((x[0] + 1) / 2 * N), 0, N - 1)), int(np.clip(np.floor((y[0] + 1) / 2 * N), 0, N - 1))
    return int(f[0]) * N * N + i[1] * N + i[0]
RIFT_SPACING_KM = 40.0


def iced(c):
    f, x, y = sphere.dir_to_face_xy(np.asarray(c, np.float64)[None])
    i = int(np.clip(np.floor((x[0] + 1) / 2 * N), 0, N - 1)), int(np.clip(np.floor((y[0] + 1) / 2 * N), 0, N - 1))
    c = int(f[0]) * N * N + i[1] * N + i[0]
    return ice[c] > 1e4 or temp[c] < MIN_TEMP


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
        if rank[i] >= 0.5 and not iced(centre(kind, r)) and (kind != "gorges" or desert[cell_of(centre(kind, r))]):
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

# Rifts: flat land, picked in a hashed order, far apart.
from scipy import ndimage  # noqa: E402
h1 = np.load(os.path.join(d["source"], "h.npy")).astype(np.float64)
ocean1 = np.load(os.path.join(d["source"], "ocean.npy")) > 0
Q1 = np.load(os.path.join(d["source"], "Q_m3s.npy"))
hf = h1.reshape(6, N, N)
relief = (np.stack([ndimage.maximum_filter(hf[f], 5, mode="nearest") - ndimage.minimum_filter(hf[f], 5, mode="nearest") for f in range(6)])).reshape(-1)
flat = (~ocean1) & (ice <= 1e4) & (temp >= MIN_TEMP_RIFT) & (relief < 40) & (Q1 < 1.0) & desert
cells = np.nonzero(flat)[0]
order = cells[np.argsort((cells * 2654435761) % 4294967296)]
xyz1 = sphere.planet_xyz(N, 1.0)
rifts, rift_dirs = [], []
cos_rift = np.cos(RIFT_SPACING_KM * 1000 / R)
for c in order:
    v = xyz1[c] / np.linalg.norm(xyz1[c])
    if rift_dirs and (np.array(rift_dirs) @ v).max() > cos_rift:
        continue
    rift_dirs.append(v)
    rifts.append(dict(kind="rift", index=int(c), score=0.0, rank=1.0, record=dict(dir=v.round(6).tolist(), reliefM=round(float(relief[c]), 1), seed=int(c % 9973))))
print("rifts", len(rifts))

# Slot canyons: in dry layered country along the desert's own drainage (ephemeral washes, Q 0.05-2 m3/s), a reach of
# up to 10 cells down its receivers; SLOT_SPACING_KM apart, in a hashed order.
SLOT_SPACING_KM = 25.0
rcv1 = np.load(os.path.join(d["source"], "receiver.npy"))
wash = desert & (~ocean1) & (Q1 >= 0.05) & (Q1 < 2.0) & (ice <= 1e4)
cells = np.nonzero(wash)[0]
order = cells[np.argsort((cells * 2246822519) % 4294967296)]
slots, slot_dirs = [], []
cos_slot = np.cos(SLOT_SPACING_KM * 1000 / R)
for c in order:
    v = xyz1[c] / np.linalg.norm(xyz1[c])
    if slot_dirs and (np.array(slot_dirs) @ v).max() > cos_slot:
        continue
    chain = [int(c)]
    while len(chain) < 10 and rcv1[chain[-1]] >= 0 and wash[rcv1[chain[-1]]]:
        chain.append(int(rcv1[chain[-1]]))
    if len(chain) < 4:
        continue
    slot_dirs.append(v)
    pts = [(xyz1[k] / np.linalg.norm(xyz1[k])).round(6).tolist() for k in chain]
    slots.append(dict(kind="slot", index=int(c), score=0.0, rank=1.0, record=dict(pts=pts, qM3s=round(float(Q1[chain].max()), 2), seed=int(c % 9973))))
print("slots", len(slots))

# Fin fields: sandstone cut along one set of joints and worn into fins (formation.js, kind fins), in dry layered
# country on fairly level ground; their joints run one way within a region (one stress field): JOINT_REGION_KM.
FIN_SPACING_KM, JOINT_REGION_KM = 6.0, 40.0
level = desert & (~ocean1) & (ice <= 1e4) & (relief < 80) & (Q1 < 0.5)
cells = np.nonzero(level)[0]
order = cells[np.argsort((cells * 3266489917) % 4294967296)]
fins, fin_dirs = [], []
cos_fin = np.cos(FIN_SPACING_KM * 1000 / R)
for c in order:
    v = xyz1[c] / np.linalg.norm(xyz1[c])
    if fin_dirs and (np.array(fin_dirs) @ v).max() > cos_fin:
        continue
    fin_dirs.append(v)
    region = np.floor(v * R / (JOINT_REGION_KM * 1000)).astype(np.int64)
    joint = float(((region[0] * 73856093) ^ (region[1] * 19349663) ^ (region[2] * 83492791)) % 360)
    fins.append(dict(kind="formation", index=int(c), score=0.0, rank=1.0, record=dict(dir=v.round(6).tolist(), form="fins", joint=joint, seed=int(c % 9973))))
print("fin fields", len(fins))

taken = select(spacing_km)
names = {"gorge": "gorges", "cliff": "cliffs", "waterfall": "waterfalls"}
landmarks = [dict(kind=cands[j]["kind"], index=cands[j]["index"], score=cands[j]["score"], rank=cands[j]["rank"],
                  record=d[names[cands[j]["kind"]]][cands[j]["index"]]) for j in taken]
# Rifts not within APART_KM of another landmark.
cos_apart = np.cos(apart_km * 1000 / R)
others = np.array([centre(names[l["kind"]], l["record"]) for l in landmarks]) if landmarks else np.zeros((0, 3))
landmarks += [r for r in rifts if not len(others) or (others @ np.array(r["record"]["dir"])).max() <= cos_apart]
others = np.array([np.array(l["record"].get("dir") or l["record"].get("centre") or l["record"]["pts"][len(l["record"]["pts"]) // 2]) for l in landmarks])
landmarks += [sl for sl in slots if (others @ np.array(sl["record"]["pts"][len(sl["record"]["pts"]) // 2])).max() <= cos_apart]
# Fin fields not within 1.5 km of the larger landmarks (they may be nearer one another than those).
others = np.array([np.array(l["record"].get("dir") or l["record"].get("centre") or l["record"]["pts"][len(l["record"]["pts"]) // 2]) for l in landmarks])
# Sandstone fins only where the terrain shows sandstone country: this export draws its dry layered country as steppe
# grass, and a sandstone tower on a meadow is pasted on (owner). Kept out until the terrain's cover shows the geology.
# Spires instead: needles of the mountain's own rock on summits and spurs in steep high country, among rock slopes.
SPIRE_SPACING_KM = 5.0
relief2 = (np.stack([ndimage.maximum_filter(hf[f], 5, mode="nearest") for f in range(6)])).reshape(-1) - h1
summit = (np.stack([ndimage.maximum_filter(hf[f], 3, mode="nearest") for f in range(6)])).reshape(-1) <= h1 + 1e-3
belt = np.load(os.path.join(d["source"], "prov_belt.npy"))
rocky = (~ocean1) & (ice <= 1e4) & (temp > -2) & (relief2 >= 150) & (summit | (belt > 0.5)) & (Q1 < 0.5)
cells = np.nonzero(rocky)[0]
order = cells[np.argsort((cells * 2654435769) % 4294967296)]
spires, spire_dirs = [], []
for c in order:
    v = xyz1[c] / np.linalg.norm(xyz1[c])
    if spire_dirs and (np.array(spire_dirs) @ v).max() > np.cos(SPIRE_SPACING_KM * 1000 / R):
        continue
    spire_dirs.append(v)
    region = np.floor(v * R / (JOINT_REGION_KM * 1000)).astype(np.int64)
    joint = float(((region[0] * 73856093) ^ (region[1] * 19349663) ^ (region[2] * 83492791)) % 360)
    spires.append(dict(kind="formation", index=int(c), score=0.0, rank=1.0, record=dict(dir=v.round(6).tolist(), form="spires", joint=joint, seed=int(c % 9973))))
print("spire sites", len(spires))
landmarks += [f for f in spires if (others @ np.array(f["record"]["dir"])).max() <= np.cos(1500 / R)]
counts = {k: sum(l["kind"] == k for l in landmarks) for k in ("gorge", "cliff", "waterfall", "rift", "slot", "formation")}
json.dump(dict(source=src, spacingKm=spacing_km, apartKm=apart_km, criteria=__doc__, counts=counts, landmarks=landmarks), open(out, "w"))
print("wrote", len(landmarks), counts, "->", out)
