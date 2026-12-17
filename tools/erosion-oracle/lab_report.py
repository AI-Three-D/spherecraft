"""Pictures and numbers of a lab scenario (run_lab.py), optionally against a reference scenario.

  python lab_report.py NAME [--ref baseline-t18c] [--out DIR]

Writes into DIR (default DATA/lab/NAME/report):
  globe_ice.png        the L0 globe (equirectangular) with the ice at six times of the history
  globe_glacial.png    the ice at its thickest and today, glacial erosion and till over the run (ice as a state)
  ice_history.png      share of land under ice, and how far towards the equator it reaches, through time
  site_SITE.png        per window: terrain with lakes and rivers by type; lakes the simulation made against those it
                       kept; glacial erosion; ice (how long, when last); a ground-level view
  lake_sizes.png       lake size-frequency (made and kept), with the power law of real lakes
  river_types.png      river length by type in each class of window
  summary.md           the numbers, and the comparison with real landscapes
"""
from __future__ import annotations

import argparse
import json
import math
import os

import numpy as np
from PIL import Image, ImageDraw

from oracle import hydrometrics as hm
from oracle import labrec, render, sphere, view

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.abspath(os.path.join(HERE, "../../../spherecraft-erosion-data/oracle"))
TYPE_COLOURS = np.array([[235, 248, 255], [24, 60, 150], [242, 142, 43], [89, 161, 79], [92, 160, 225]], np.float64)
TYPE_NAMES = ["steep (step-pool, cascade)", "canyon", "braided", "meandering", "transitional"]


def font_label(img, text, xy=(4, 2)):
    d = ImageDraw.Draw(img)
    w = 7 * len(text) + 8
    d.rectangle([xy[0] - 2, xy[1] - 1, xy[0] + w, xy[1] + 13], fill=(0, 0, 0))
    d.text((xy[0] + 2, xy[1]), text, fill=(255, 255, 255))
    return img


# ----------------------------------------------------------------------------------------------------------------
# globe

def equirect_index(N, width):
    H = width // 2
    lon = (np.arange(width) + 0.5) / width * 2 * np.pi - np.pi
    lat = np.pi / 2 - (np.arange(H) + 0.5) / H * np.pi
    LON, LAT = np.meshgrid(lon, lat)
    d = np.stack([np.cos(LAT) * np.cos(LON), np.sin(LAT), np.cos(LAT) * np.sin(LON)], -1).reshape(-1, 3)
    f, x, y = sphere.dir_to_face_xy(d)
    i = np.clip(((x + 1) * 0.5 * N).astype(np.int64), 0, N - 1)
    j = np.clip(((y + 1) * 0.5 * N).astype(np.int64), 0, N - 1)
    return (f * N * N + j * N + i).reshape(H, width)


def globe_base(L, idx):
    N = L.ny
    h = L.load("h").astype(np.float64)
    shade = np.concatenate([render.hillshade(h.reshape(6, N, N)[f], L.dx, exaggeration=2.0).reshape(-1)
                            for f in range(6)])
    rgb = render._land_rgb(h) * (0.35 + 0.75 * shade[:, None])
    rgb[L.ocean] = np.array([38, 70, 118.0])
    return rgb[idx]


def globe_ice(L, out, width=900):
    t, ice, lake, warm = labrec.load_frames(L.dir)
    idx = equirect_index(L.ny, width)
    base = globe_base(L, idx)
    hist = json.load(open(os.path.join(L.dir, "lab_series.json")))["history_years"] / 1e6
    want = [0.5 * hist, 0.8 * hist, 0.87 * hist, 0.93 * hist, 0.97 * hist, hist]
    tiles = []
    for tw in want:
        k = int(np.argmin(np.abs(t - tw)))
        rgb = base.copy()
        im = ice[k][idx]
        wm = warm[k][idx]
        rgb[im] = rgb[im] * 0.25 + np.array([150, 190, 255.0]) * 0.75
        rgb[wm] = rgb[wm] * 0.25 + np.array([245, 250, 255.0]) * 0.75
        img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8))
        tiles.append(font_label(img, f"t = {t[k]:.2f} Myr  ice {100 * ice[k][L.land].mean():.0f}% of land"))
    g = render.grid(tiles, 2)
    g.save(out)
    return out


def globe_glacial(L, out, width=900):
    """The globe's ice at its thickest, today's ice, the glacial erosion of the run and its till (when recorded)."""
    idx = equirect_index(L.ny, width)
    base = globe_base(L, idx)
    tiles = []
    hmx = L.load("lab_ice_H_max")
    if hmx is not None:
        v = hmx.astype(np.float64)[idx]
        rgb = base.copy()
        m = v >= hm.ICE_COVER_M
        rgb[m] = rgb[m] * 0.2 + _colourise(v[m], 2000.0, (170, 205, 255), (15, 30, 110)) * 0.8
        tiles.append(font_label(Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)),
                                f"ice at its thickest (light..dark: 0..2000 m, max {hmx.max():.0f} m)"))
    H = L.load("ice_H")
    if H is not None:
        v = H.astype(np.float64)[idx]
        rgb = base.copy()
        m = v >= hm.ICE_COVER_M
        rgb[m] = rgb[m] * 0.2 + _colourise(v[m], 2000.0, (170, 205, 255), (15, 30, 110)) * 0.8
        tiles.append(font_label(Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)),
                                f"ice today (max {H.max():.0f} m)"))
    eg = L.load("lab_ero_glacial")
    if eg is not None:
        v = eg.astype(np.float64)[idx]
        rgb = base.copy() * 0.6
        m = v > 1
        rgb[m] = _colourise(np.log10(v[m]), 3.5, (90, 60, 140), (255, 230, 120))
        tiles.append(font_label(Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)),
                                f"glacial erosion over the run (log 1..3000 m, max {eg.max():.0f} m)"))
    tl = L.load("lab_till")
    if tl is not None:
        v = tl.astype(np.float64)[idx]
        rgb = base.copy() * 0.6
        m = v > 0.5
        rgb[m] = _colourise(np.log10(v[m]), 2.5, (120, 90, 60), (255, 220, 150))
        tiles.append(font_label(Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)),
                                f"till and moraines left (log 0.5..300 m, max {tl.max():.0f} m)"))
    if not tiles:
        return None
    render.grid(tiles, 2).save(out)
    return out

def ice_history_chart(series_list, out):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, ax = plt.subplots(2, 1, figsize=(9, 5.5), sharex=True)
    for name, s in series_list:
        t = [r["t_myr"] for r in s["series"]]
        ax[0].plot(t, [100 * r["ice_land_frac"] for r in s["series"]], lw=1.2, label=f"{name}: ice")
        ax[0].plot(t, [100 * r["warm_ice_land_frac"] for r in s["series"]], lw=1.0, ls="--",
                   label=f"{name}: warm-based (eroding)")
        ax[1].plot(t, [r["ice_eq_limit_n"] if r["ice_eq_limit_n"] is not None else np.nan for r in s["series"]],
                   lw=1.2, label=f"{name}: north")
        ax[1].plot(t, [-r["ice_eq_limit_s"] if r["ice_eq_limit_s"] is not None else np.nan for r in s["series"]],
                   lw=1.2, ls="--", label=f"{name}: south")
    ax[0].set_ylabel("land under ice (%)")
    ax[1].set_ylabel("ice reaches to |lat| (deg)")
    ax[1].set_xlabel("planet history (Myr)")
    for a in ax:
        a.grid(alpha=0.3)
        a.legend(fontsize=8)
    fig.tight_layout()
    fig.savefig(out, dpi=110)
    plt.close(fig)
    return out


# ----------------------------------------------------------------------------------------------------------------
# windows

def _core(a, L):
    r = L.region
    return np.asarray(a).reshape(r.ny, r.nx)[r.halo:r.ny - r.halo, r.halo:r.nx - r.halo]


def _colourise(v, vmax, c0, c1):
    t = np.clip(v / max(vmax, 1e-9), 0, 1)[..., None]
    return np.array(c0, np.float64) * (1 - t) + np.array(c1, np.float64) * t


def site_sheet(L, out, title, scale=2):
    h = L.load("h").astype(np.float64)
    hc = _core(h, L)
    oc = _core(L.ocean, L)
    dx = L.dx
    shade = render.hillshade(hc, dx, exaggeration=1.5)
    base = render._land_rgb(hc) * (0.35 + 0.75 * shade[..., None])
    base[oc] = np.array([38, 70, 118.0])
    inow = hm.ice_now(L)
    ice = np.zeros_like(oc) if inow is None else _core(inow, L) & ~oc
    base[ice] = np.array([236.0, 241.0, 248.0]) * (0.55 + 0.45 * shade[ice][..., None])   # today's ice
    panels = []
    # 1 terrain, lakes kept, rivers by type
    typ, _ = hm.river_types(L)
    t = _core(typ["type"], L)
    ld = _core(L.load("lake_depth"), L)
    a = base.copy()
    lk = (ld > 0) & ~oc & ~ice
    a[lk] = _colourise(ld[lk], 30.0, (110, 160, 215), (20, 50, 130))
    for k in range(5):
        m = (t == k)
        a[m] = TYPE_COLOURS[k]
    panels.append(("lakes kept + rivers by type (ice today white)", a))
    # 2 lakes made (before fill_shallow) against kept
    b = base.copy()
    if L.has("lab_h_prefill"):
        hy = hm.prefill_hydrology(L)
        made = (_core(hy["lake_depth"], L) > 0) & ~ice
        b[made & ~lk] = np.array([235, 120, 60.0])
        b[lk] = np.array([40, 90, 200.0])
        lab_b = "lakes made (orange) / kept (blue), ice white"
    else:
        b[lk] = np.array([40, 90, 200.0])
        lab_b = "lakes kept"
    panels.append((lab_b, b))
    # 3 glacial erosion (m)
    c = base.copy() * 0.6
    if L.has("lab_ero_glacial"):
        ge = _core(L.load("lab_ero_glacial"), L)
        m = ge > 1
        c[m] = _colourise(np.log10(ge[m]), 3.0, (90, 60, 140), (255, 230, 120))
        lab_c = f"glacial erosion (log, max {ge.max():.0f} m)"
    else:
        lab_c = "glacial erosion: not recorded"
    panels.append((lab_c, c))
    # 4 ice: its greatest thickness (the ice as a state), or the years under it (the old glacier rule)
    e = base.copy()
    if L.has("lab_ice_H_max") and float(np.max(L.load("lab_ice_H_max"))) > 0:
        hmx = _core(L.load("lab_ice_H_max"), L).astype(np.float64)
        m = hmx >= hm.ICE_COVER_M
        e[m] = e[m] * 0.25 + _colourise(hmx[m], 1000.0, (150, 190, 255), (20, 40, 120)) * 0.75
        e[ice] = np.array([255, 255, 255.0])
        lab_e = f"ice at its thickest (light..dark blue, max {hmx.max():.0f} m), today's ice white"
    elif L.has("lab_ice_years"):
        iy = _core(L.load("lab_ice_years"), L)
        last = _core(L.load("lab_ice_last_myr"), L)
        m = iy > 0
        e[m] = e[m] * 0.3 + _colourise(iy[m] / 1e6, 2.6, (160, 200, 255), (255, 255, 255))[...] * 0.7
        ice_now = np.isfinite(last) & (np.nanmax(last) - last < 1e-3) if np.any(np.isfinite(last)) else np.zeros_like(m)
        e[ice_now] = np.array([255, 255, 255.0])
        lab_e = f"ice: years under it (blue..white), ice today white"
    else:
        lab_e = "ice: not recorded"
    panels.append((lab_e, e))
    # 5 till and moraines (m)
    f5 = base.copy() * 0.6
    if L.has("lab_till") and float(np.max(L.load("lab_till"))) > 0:
        tl = _core(L.load("lab_till"), L).astype(np.float64)
        m = tl > 0.5
        f5[m] = _colourise(np.log10(tl[m]), 2.5, (120, 90, 60), (255, 220, 150))
        lab_f = f"till and moraines (log, max {tl.max():.0f} m)"
    else:
        lab_f = "till: not recorded"
    panels.append((lab_f, f5))
    # 6 valley cross-section shape: V (blue) .. U (red)
    g6 = base.copy() * 0.6
    _, cells, bb = hm.valley_shape(L, per_cell=True)
    if cells is not None and cells.size:
        cm = np.zeros(L.n, bool)
        cm[cells] = True
        bv = np.zeros(L.n)
        bv[cells] = bb
        cc, bc = _core(cm, L), _core(bv, L)
        g6[cc] = _colourise(np.clip(bc[cc] - 0.5, 0, 2.0), 2.0, (60, 120, 255), (255, 60, 40))
    panels.append(("valley shape: V (blue, b 0.5) .. U (red, b 2.5)", g6))
    imgs = []
    for lab, arr in panels:
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)[::-1])
        img = img.resize((img.width * scale, img.height * scale), Image.NEAREST)
        imgs.append(font_label(img, lab))
    row = render.grid(imgs, 3)
    v = perspective_for(L, width=row.width - 8, height=int(0.42 * row.width))
    font_label(v, "ground view: 4 km up the largest river, looking down it (camera 250 m above the river)")
    sheet = Image.new("RGB", (row.width, row.height + v.height + 30), (20, 20, 20))
    sheet.paste(row, (0, 0))
    sheet.paste(v, (4, row.height))
    font_label(sheet, title, (8, sheet.height - 22))
    d = ImageDraw.Draw(sheet)
    x = 8 + 7 * len(title) + 30
    for k, nm in enumerate(TYPE_NAMES):
        d.rectangle([x, sheet.height - 20, x + 14, sheet.height - 8], fill=tuple(int(c) for c in TYPE_COLOURS[k]))
        d.text((x + 18, sheet.height - 21), nm, fill=(230, 230, 230))
        x += 18 + 7 * len(nm) + 16
    sheet.save(out)
    return out


def perspective_for(L, width=1200, height=500):
    """A ground-level view chosen by rule: the largest river at least 10 km inside the window's core, seen from 4 km
    upstream along the river itself, 250 m above it, looking down the valley."""
    r = L.region
    h = L.grid(L.load("h"))[0].astype(np.float64)
    Q = L.load("Q_m3s").astype(np.float64)
    rcv = L.load("receiver").astype(np.int64)
    ld = L.load("lake_depth").astype(np.float64)
    inner = np.zeros((r.ny, r.nx), bool)
    m = r.halo + int(round(10000.0 / L.dx))
    inner[m:r.ny - m, m:r.nx - m] = True
    inow = hm.ice_now(L)
    ice = np.zeros(L.n, bool) if inow is None else inow
    cand = np.where(inner.reshape(-1) & (ld <= 0) & ~L.fixed & ~ice, Q, -1.0)
    t = int(np.argmax(cand)) if cand.max() > 0 else (r.ny // 2) * r.nx + r.nx // 2   # all under ice: centre
    # walk upstream along the largest donor
    donors = {}
    ok = rcv >= 0
    src = np.nonzero(ok)[0]
    best = np.full(L.n, -1, np.int64)
    bq = np.full(L.n, -1.0)
    for a, b in zip(src, rcv[ok]):
        if Q[a] > bq[b]:
            bq[b] = Q[a]
            best[b] = a
    c = t
    walked = 0.0
    while walked < 4000.0 and best[c] >= 0:
        walked += np.linalg.norm(L.xyz[c] - L.xyz[best[c]])
        c = int(best[c])
    tj, ti = divmod(t, r.nx)
    cj, ci = divmod(c, r.nx)
    if (ci, cj) == (ti, tj):
        ci, cj = ti - 8, tj
    heading = math.degrees(math.atan2(tj - cj, ti - ci))
    wd = L.grid(ld)[0].copy()
    wd[(L.grid(Q)[0] >= 1.0) & (wd <= 0)] = 0.6
    allu = L.load("alluvium")
    img = view.perspective(h, L.dx, (float(ci), float(cj)), 250.0, heading, pitch=0.16, fov_deg=70, width=width,
                           height=height, far=25000.0, water_depth=wd,
                           alluvium=None if allu is None else L.grid(allu)[0], exaggeration=1.0,
                           ice=L.grid(ice)[0])
    return img


# ----------------------------------------------------------------------------------------------------------------
# pooled charts

HYDROLAKES_PER_KM2 = 1.43e6 / 1.33e8   # lakes of at least 0.1 km^2 (HydroLAKES, Messager et al. 2016) per km^2 of
                                       # land outside Antarctica and Greenland: the world's average lake density


def lake_size_chart(rows_by_state, out, land_km2=None):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, ax = plt.subplots(figsize=(6.5, 4.5))
    for state, rows in rows_by_state.items():
        A = np.sort([r["area_km2"] for r in rows])[::-1]
        if A.size == 0:
            continue
        ax.loglog(A, np.arange(1, A.size + 1), marker=".", ls="none", label=f"{state} ({A.size} lakes)")
    if land_km2:
        a = np.logspace(-1, 2, 20)
        ax.loglog(a, HYDROLAKES_PER_KM2 * land_km2 * (a / 0.1) ** -1.14, "k--", lw=1,
                  label=f"Earth's average on {land_km2:,.0f} km$^2$ of land (HydroLAKES density, tau 2.14)")
        ax.loglog(a, 3 * HYDROLAKES_PER_KM2 * land_km2 * (a / 0.1) ** -1.14, "k:", lw=1,
                  label="three times that (formerly glaciated lowland, ~10 % water)")
    ax.set_xlabel("lake area (km$^2$)")
    ax.set_ylabel("number of lakes this large or larger")
    ax.grid(alpha=0.3, which="both")
    ax.legend(fontsize=8)
    fig.tight_layout()
    fig.savefig(out, dpi=110)
    plt.close(fig)
    return out


def river_type_chart(metrics, out):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    by_class = {}
    for name, r in metrics["windows"].items():
        c = r["site"]["class"]
        d = by_class.setdefault(c, {k: 0.0 for k in ("steep", "canyon", "braided", "meandering", "transitional")})
        for k, v in r["rivers"].get("km_by_type", {}).items():
            d[k] += v
    classes = list(by_class)
    fig, ax = plt.subplots(figsize=(8, 4.2))
    bottom = np.zeros(len(classes))
    for k, (key, col) in enumerate(zip(("steep", "canyon", "braided", "meandering", "transitional"), TYPE_COLOURS)):
        v = np.array([by_class[c][key] for c in classes])
        ax.bar(classes, v, bottom=bottom, color=col / 255, edgecolor="k", lw=0.4, label=TYPE_NAMES[k])
        bottom += v
    ax.set_ylabel("river length, Q >= 0.25 m$^3$/s (km)")
    ax.tick_params(axis="x", rotation=25)
    ax.legend(fontsize=8)
    fig.tight_layout()
    fig.savefig(out, dpi=110)
    plt.close(fig)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("name")
    ap.add_argument("--out", default=None)
    ap.add_argument("--ref", default=None, help="a reference scenario drawn beside this one where it applies")
    a = ap.parse_args()
    lab = os.path.join(DATA, "lab", a.name)
    out = a.out or os.path.join(lab, "report")
    os.makedirs(out, exist_ok=True)
    metrics = json.load(open(os.path.join(lab, "metrics.json")))
    sc = metrics["scenario"]
    l0 = sc["l0"].get("reuse") or os.path.join(lab, "l0")
    l0 = l0 if os.path.isabs(l0) else os.path.join(DATA, l0)
    if os.path.exists(os.path.join(l0, "lab_frames.npz")):
        L0 = hm.Level(l0)
        globe_ice(L0, os.path.join(out, "globe_ice.png"))
        globe_glacial(L0, os.path.join(out, "globe_glacial.png"))
        series = [(a.name, labrec.load_series(l0))]
        if a.ref:
            rl0 = os.path.join(DATA, "lab", a.ref, "l0")
            if os.path.exists(os.path.join(rl0, "lab_series.json")):
                series.append((a.ref, labrec.load_series(rl0)))
        ice_history_chart(series, os.path.join(out, "ice_history.png"))
    rows = {"made": [], "kept": []}
    import csv
    p = os.path.join(lab, "lakes.csv")
    if os.path.exists(p):
        for r in csv.DictReader(open(p)):
            rows[r["state"]].append({"area_km2": float(r["area_km2"])})
    land = sum(r["lakes_kept"]["land_km2"] for r in metrics["windows"].values())
    lake_size_chart(rows, os.path.join(out, "lake_sizes.png"), land)
    river_type_chart(metrics, os.path.join(out, "river_types.png"))
    for name, r in metrics["windows"].items():
        d = os.path.join(lab, "sites", name, "L1")
        L = hm.Level(d)
        lk, lm = r["lakes_kept"], r.get("lakes_made", {})
        title = (f"{name} ({r['site']['class']}, T {r['site']['means']['temp']:.0f} C): lakes kept {lk['count']} "
                 f"/ made {lm.get('count', '-')}")
        site_sheet(L, os.path.join(out, f"site_{name}.png"), title)
        print("sheet", name, flush=True)


if __name__ == "__main__":
    main()
