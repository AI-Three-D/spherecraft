"""Where complex-terrain features belong, from the oracle's own level (planet-wide L1): landform-feature records for the
carve generators (docs/erosion_review/INTEGRATION_PLAN_2026-12-19.md B2), with maps.

  python placement.py L1_DIR OUT_DIR [LANDFORM_DIR]

Criteria (L1 cells of about 200 m; the rock's hardness at any depth from the oracle's own rock model,
oracle/tectonics.py Rock.hardness at rock-frame elevation h - uplift_total):
  outcrop    the base of a hard bed: the rock model's formations (about 200 m, varying) are hard in their lowest 35 %
             over the softer top of the one below (contrast 1.3 x the bedding strength `strata`), and a plateau's
             caprock (contrast 1.6 x plateau) over the old surface; a cell's elevation span (its slope across it)
             crossing one has it outcropping inside the cell, at a known height.
  waterfall  a river (Q >= 0.5 m3/s) whose bed, from a cell down to its receiver, crosses an outcrop of contrast
             >= 0.6 and falls >= 10 m there (Niagara: the fall stands on the hard bed); or a hanging tributary:
             entering a channel with >= 10 x its discharge on glaciated ground, falling >= 20 m.
  gorge      a reach of >= 3 channel cells (Q >= 1 m3/s) whose valley is deep and narrow (>= 120 m of relief within
             2 cells) through hard rock (surface hardness in the land's top 40 %) or a plateau's caprock.
  cliff      steep ground (gradient >= 0.45) off the channels with an outcrop of contrast >= 0.6: a hard bed standing
             as a wall over the soft rock below; bands of connected cells, scored by contrast x steepness x length.
Writes OUT_DIR/features.json (records: directions, sizes), stats.json (counts, by landform), and maps (face hillshades
with the features drawn: face-F.png), plus crops at random features of each kind (crops/KIND-k.png)."""
import json, os, sys
import numpy as np
from scipy import ndimage

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from oracle import sphere, tectonics, levels  # noqa: E402

l1, out = sys.argv[1], sys.argv[2]
lf_dir = sys.argv[3] if len(sys.argv) > 3 else None
os.makedirs(f"{out}/crops", exist_ok=True)
N = 1024
R = levels.R_PLANET
L = lambda k: np.load(f"{l1}/{k}.npy")
h, Q, rcv = L("h").astype(np.float64), L("Q_m3s"), L("receiver")
ocean, ice = L("ocean") > 0, L("ice_flux")
uplift = L("uplift_total")
meta = json.load(open(f"{l1}/meta.json"))
xyz = sphere.planet_xyz(N, R)
dx = levels.face_dx(N)
land = ~ocean
print("grid", xyz.shape, "dx", round(dx, 1), flush=True)

# --- rock: hardness at the surface and 40 m down (the rock model the level ran with)
prov = tectonics.provinces(xyz, dx)
P = meta["params"]
rock = tectonics.Rock(prov, xyz, dx, P["K"], P["sc"], P["D"], P["G"], tectonics.LATERAL)
rz = h - uplift
H0 = rock.hardness(rz)
H40 = rock.hardness(rz - 40.0)
hard_land = H0[land]
h60, h80 = np.percentile(hard_land, 60), np.percentile(hard_land, 80)
print("hardness p60/p80", round(h60, 2), round(h80, 2), flush=True)

# --- drainage: slope to the receiver, the main donor (largest discharge flowing in)
has = rcv >= 0
dist = np.full(h.shape, np.nan)
dist[has] = np.linalg.norm(xyz[has] - xyz[rcv[has]], axis=1)
s = np.zeros(h.shape)
s[has] = (h[has] - h[rcv[has]]) / dist[has]
drop = np.zeros(h.shape)
drop[has] = h[has] - h[rcv[has]]
order = np.argsort(Q)                      # ascending: the largest donor written last wins
donor = np.full(h.shape, -1, np.int64)
src = order[has[order]]
donor[rcv[src]] = src
chan = land & (Q >= 0.5) & has


def walk(start, nxt, k):
    """Cells k steps along nxt (-1 stops)."""
    out = [start]
    c = start
    for _ in range(k):
        c = np.where(c >= 0, nxt[np.maximum(c, 0)], -1)
        out.append(c)
    return out


idx = np.arange(h.size)
down = walk(idx, rcv, 3)[1:]
up = walk(idx, donor, 3)[1:]
ctx = np.stack([np.where(c >= 0, s[np.maximum(c, 0)], np.nan) for c in down + up])
ctx_med = np.nanmedian(ctx, axis=0)

# --- outcrops: does a cell's elevation span (or a river's bed to its receiver) cross the base of a hard bed?
bed = rock.bedding
th = bed.scales[0][0]                      # formation thickness (m), varying
grad = np.zeros(h.shape)
for f in range(6):
    gy, gx = np.gradient(h.reshape(6, N, N)[f], dx)
    grad.reshape(6, N, N)[f] = np.hypot(gx, gy)


def outcrop(z_lo, z_hi):
    """Contrast of the strongest hard-bed base between rock-frame elevations z_lo < z_hi (0 if none), and its height."""
    a, b = (z_lo + bed.tilt) / th, (z_hi + bed.tilt) / th
    crosses = np.floor(b) > np.floor(a)
    c_form = np.where(crosses, 1.3 * bed.strata, 0.0)
    z_form = np.floor(b) * th - bed.tilt
    cap = rock.cap_base
    c_cap = np.where((z_lo < cap) & (z_hi >= cap), 1.6 * prov.plateau, 0.0)
    use_cap = c_cap > c_form
    return np.where(use_cap, c_cap, c_form), np.where(use_cap, cap, z_form)


half = grad * dx / 2
slope_c, slope_z = outcrop(rz - half, rz + half)
riv_lo = np.where(has, h[np.maximum(rcv, 0)] - uplift, rz)
river_c, river_z = outcrop(np.minimum(riv_lo, rz), np.maximum(riv_lo, rz))

# --- waterfalls
knick = chan & (river_c >= 0.6) & (drop >= 10)
qr = np.zeros(h.shape)
qr[has] = Q[rcv[has]]
ice_r = np.zeros(h.shape)
ice_r[has] = ice[rcv[has]]
hanging = chan & (qr >= 10 * Q) & (ice_r > 1e4) & (drop >= 20)
falls = knick | hanging
print("waterfalls: on hard beds", int(knick.sum()), "hanging", int(hanging.sum()), flush=True)

# --- gorges: deep, narrow valleys of rivers through hard rock or caprock
hf = h.reshape(6, N, N)
relief2 = np.stack([ndimage.maximum_filter(hf[f], 5, mode="nearest") for f in range(6)]).reshape(-1) - h
plateau = prov.plateau
gorge_cell = land & (Q >= 1.0) & has & (relief2 >= 120) & ((H0 >= h60) | (plateau > 0.3))
# reaches: chains of gorge cells along the receivers
nxt_g = np.where(gorge_cell & (rcv >= 0), rcv, -1)
nxt_g = np.where((nxt_g >= 0) & gorge_cell[np.maximum(nxt_g, 0)], nxt_g, -1)
has_up = np.zeros(h.size, bool)
has_up[nxt_g[nxt_g >= 0]] = True
gorges = []
for head in np.nonzero(gorge_cell & ~has_up)[0]:
    chain = [head]
    while nxt_g[chain[-1]] >= 0 and len(chain) < 500:
        chain.append(nxt_g[chain[-1]])
    if len(chain) >= 3:
        c = np.array(chain)
        gorges.append(dict(pts=(xyz[c] / R).round(6).tolist(), lengthM=round(float(dist[c[:-1]].sum()), 0),
                           depthM=round(float(relief2[c].mean()), 1), qM3s=round(float(Q[c].max()), 2),
                           hardness=round(float(H0[c].mean()), 2), plateau=round(float(plateau[c].mean()), 2)))
print("gorges", len(gorges), flush=True)

# --- cliff bands: hard beds outcropping on steep ground
score_c = slope_c * np.clip(grad / 0.6, 0, 1)
cliff_cell = land & ~chan & (grad >= 0.45) & (slope_c >= 0.6)
cliffs = []
lab_all = np.zeros(h.shape, np.int32)
for f in range(6):
    lab, n = ndimage.label(cliff_cell.reshape(6, N, N)[f], structure=np.ones((3, 3)))
    if n == 0:
        continue
    objs = ndimage.find_objects(lab)
    for k, sl in enumerate(objs, start=1):
        if sl is None:
            continue
        sub = lab[sl] == k
        if sub.sum() < 3:
            continue
        jj, ii = np.nonzero(sub)
        jj, ii = jj + sl[0].start, ii + sl[1].start
        cells = f * N * N + jj * N + ii
        span = float(np.hypot(np.ptp(ii), np.ptp(jj)) * dx) + dx
        centre = xyz[cells].mean(0)
        cliffs.append(dict(centre=(centre / np.linalg.norm(centre)).round(6).tolist(), cells=int(cells.size),
                           lengthM=round(span, 0), contrast=round(float(slope_c[cells].mean()), 2),
                           outcropZ=round(float(np.median(slope_z[cells] + uplift[cells])), 0),
                           slope=round(float(grad[cells].mean()), 2), caprock=bool((prov.plateau[cells] > 0.3).mean() > 0.5),
                           score=round(float(score_c[cells].mean() * span / 1000), 3)))
        lab_all[cells] = len(cliffs)
print("cliff bands", len(cliffs), flush=True)

wf = []
for c in np.nonzero(falls)[0]:
    wf.append(dict(dir=(xyz[c] / R).round(6).tolist(), dropM=round(float(drop[c]), 1), qM3s=round(float(Q[c]), 2),
                   slope=round(float(s[c]), 3), kind="hanging" if hanging[c] and not knick[c] else "hard bed",
                   contrast=round(float(river_c[c]), 2), lipZ=round(float(river_z[c] + uplift[c]), 1)))
json.dump(dict(source=os.path.abspath(l1), criteria=__doc__, waterfalls=wf, gorges=gorges, cliffs=cliffs),
          open(f"{out}/features.json", "w"))

# --- stats, by landform
stats = dict(waterfalls=len(wf), on_hard_beds=int(knick.sum()), hanging=int(hanging.sum()), gorges=len(gorges),
             gorge_km=round(sum(g["lengthM"] for g in gorges) / 1000, 1), cliff_bands=len(cliffs),
             cliff_km=round(sum(c["lengthM"] for c in cliffs) / 1000, 1),
             waterfall_drop_m=np.percentile([w["dropM"] for w in wf], [10, 50, 90]).round(0).tolist() if wf else None,
             gorge_depth_m=np.percentile([g["depthM"] for g in gorges], [10, 50, 90]).round(0).tolist() if gorges else None,
             cliff_length_m=np.percentile([c["lengthM"] for c in cliffs], [10, 50, 90]).round(0).tolist() if cliffs else None,
             cliff_bands_over_1km=sum(c["lengthM"] >= 1000 for c in cliffs),
             cliff_km_over_1km=round(sum(c["lengthM"] for c in cliffs if c["lengthM"] >= 1000) / 1000, 1))
if lf_dir:
    lfc = np.load(f"{lf_dir}/landform.npy").reshape(-1)
    names = json.load(open(f"{lf_dir}/landform.json"))["names"]
    by = {}
    for kind, mask in (("waterfall", falls), ("gorge", gorge_cell), ("cliff", lab_all > 0)):
        cnt = np.bincount(lfc[mask], minlength=len(names))
        area = np.bincount(lfc[land], minlength=len(names))
        by[kind] = {names[k]: round(float(cnt[k] / max(area[k], 1) * 1e4), 2) for k in range(1, len(names))}
    stats["per_10k_land_cells_by_landform"] = by
json.dump(stats, open(f"{out}/stats.json", "w"), indent=1)
print(json.dumps(stats, indent=1))

# --- maps
from PIL import Image, ImageDraw  # noqa: E402


def shade(a, z=1.0):
    gy, gx = np.gradient(a, dx)
    l = np.array([-1, -1, 1.4]); l /= np.linalg.norm(l)
    n = np.stack([-gx * z, -gy * z, np.ones_like(a)]); n /= np.linalg.norm(n, axis=0)
    return np.clip((n * l[:, None, None]).sum(0), 0, 1)


def paint(face, sl=(slice(None), slice(None)), scale=1):
    a = hf[face][sl]
    sh = shade(a)
    oc = ocean.reshape(6, N, N)[face][sl]
    rgb = np.stack([0.55 + 0.35 * sh, 0.55 + 0.35 * sh, 0.5 + 0.3 * sh], -1)
    rgb[oc] = [0.25, 0.35, 0.55]
    for mask, col in ((cliff_cell, (0.85, 0.15, 0.1)), (gorge_cell, (1.0, 0.6, 0.0)), (falls, (0.1, 0.9, 1.0))):
        m = mask.reshape(6, N, N)[face][sl]
        if col == (0.1, 0.9, 1.0):
            m = ndimage.binary_dilation(m, iterations=1 if scale > 1 else 2)
        rgb[m] = col
    im = Image.fromarray((rgb * 255).astype(np.uint8))
    return im.resize((im.width * scale, im.height * scale), Image.NEAREST) if scale > 1 else im


for f in range(6):
    paint(f).resize((768, 768), Image.BILINEAR).save(f"{out}/face-{f}.png")
rng = np.random.default_rng(1220)
for kind, mask in (("waterfall", falls), ("gorge", gorge_cell), ("cliff", lab_all > 0)):
    cells = np.flatnonzero(mask)
    for k, c in enumerate(rng.choice(cells, size=min(6, cells.size), replace=False) if cells.size else []):
        f, j, i = np.unravel_index(c, (6, N, N))
        j0, i0 = int(np.clip(j - 32, 0, N - 64)), int(np.clip(i - 32, 0, N - 64))
        im = paint(f, (slice(j0, j0 + 64), slice(i0, i0 + 64)), scale=6)
        ImageDraw.Draw(im).text((6, 4), f"{kind} {k}: face {f} cell {i},{j} (12.9 km)", fill=(0, 0, 0))
        im.save(f"{out}/crops/{kind}-{k}.png")
print("maps written", flush=True)
