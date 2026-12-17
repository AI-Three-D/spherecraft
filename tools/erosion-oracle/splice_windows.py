"""A whole-planet L1 with lab windows spliced in, for showing a lab scenario in the game (a pipeline test).

  python splice_windows.py PLANET_L1 OUT_L1 WINDOW_DIR [WINDOW_DIR ...]

OUT_L1 must not exist. Every file of PLANET_L1 is linked (symbolic links: the planet level is only read); the
arrays the windows change are written new: h, alluvium, lake_depth, lake_label, Q_m3s, receiver, rock_hard,
prov_strata (and ice_H where a window has it). Each window (an L1 window of the lab, on the planet's own grid) gives
its water and drainage over its whole extent (core and halo): its lakes, its discharge and its receivers (in the
planet's cell numbering). Its heights replace the planet's in its core and are blended into the planet's over the
outer half of its halo, and a lake of the window that reaches into that band is dropped. Rivers end at the window's
edge (its rim drains out of it), and planet rivers run on into it. A window that crosses a cube-face edge is clipped
to its face (it blends into the planet at the face edge as at its own edge), and a window cell that drains across
the face edge ends its river there. The result is a level for game/exportAtlas.mjs; meta.json records what was spliced.
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np

FIELDS = ("h", "alluvium", "lake_depth", "lake_label", "Q_m3s", "receiver", "rock_hard", "prov_strata")


def main(argv):
    if len(argv) < 3:
        raise SystemExit(__doc__)
    planet, out, wins = argv[0], argv[1], argv[2:]
    if os.path.exists(out):
        raise SystemExit(f"{out} exists")
    meta = json.load(open(os.path.join(planet, "meta.json")))
    N = int(meta["N"])
    arr = {k: np.load(os.path.join(planet, k + ".npy")) for k in FIELDS}
    arr = {k: v.copy() for k, v in arr.items()}
    ocean = np.load(os.path.join(planet, "ocean.npy")).astype(bool)
    label_next = int(arr["lake_label"].max()) + 1
    spliced = []
    for wd in wins:
        wm = json.load(open(os.path.join(wd, "meta.json")))
        r = wm["region"]
        if int(r["N"]) != N:
            raise SystemExit(f"{wd}: window N {r['N']} is not the planet's {N}")
        face, i0, j0, nx, ny, halo = (int(r[k]) for k in ("face", "i0", "j0", "nx", "ny", "halo"))
        jj, ii = np.divmod(np.arange(nx * ny), nx)
        gi, gj = i0 + ii, j0 + jj
        inface = (gi >= 0) & (gj >= 0) & (gi < N) & (gj < N)
        pidx_all = face * N * N + np.clip(gj, 0, N - 1) * N + np.clip(gi, 0, N - 1)
        w = {k: np.load(os.path.join(wd, k + ".npy")) for k in FIELDS if os.path.exists(os.path.join(wd, k + ".npy"))}
        # distance (cells) from the window's edge or the face's, and the blend of heights over the outer half of the
        # halo
        lo_i, hi_i = max(0, -i0), min(nx, N - i0) - 1
        lo_j, hi_j = max(0, -j0), min(ny, N - j0) - 1
        edge = np.minimum(np.minimum(ii - lo_i, hi_i - ii), np.minimum(jj - lo_j, hi_j - jj)).astype(np.float64)
        rc_all = w["receiver"].astype(np.int64)
        rc_all = np.where((rc_all >= 0) & inface[np.clip(rc_all, 0, nx * ny - 1)], rc_all, -1)
        w = {k: v[inface] for k, v in w.items()}
        idx_new = np.full(nx * ny, -1, np.int64)
        idx_new[inface] = np.arange(int(inface.sum()))
        pidx = pidx_all[inface]
        edge = edge[inface]
        w["receiver"] = np.where(rc_all[inface] >= 0, idx_new[np.clip(rc_all[inface], 0, nx * ny - 1)], -1)
        nwin = pidx.size
        t = np.clip((edge - 0.5 * halo) / (0.5 * halo), 0.0, 1.0)
        wgt = t * t * (3.0 - 2.0 * t)
        land = ~ocean[pidx]
        sel = pidx[land]
        arr["h"][sel] = (wgt * w["h"] + (1.0 - wgt) * arr["h"][pidx])[land]
        for k in ("alluvium", "rock_hard", "prov_strata"):
            if k in w:
                arr[k][sel] = (wgt * w[k] + (1.0 - wgt) * arr[k][pidx])[land]
        # the planet's own lakes inside the window go; the window's lakes come in, unless they reach the blend band
        old = np.unique(arr["lake_label"][pidx][arr["lake_depth"][pidx] > 0])
        for lb in old:
            if lb < 0:
                continue
            m = arr["lake_label"] == lb
            arr["lake_depth"][m] = 0.0
            arr["lake_label"][m] = -1
        wl = w["lake_label"].astype(np.int64)
        wd_ = w["lake_depth"].astype(np.float64)
        bad = np.unique(wl[(wd_ > 0) & (wgt < 1.0)])
        keep = (wd_ > 0) & (wl >= 0) & ~np.isin(wl, bad) & land
        labels = np.unique(wl[keep])
        remap = {int(lb): label_next + k for k, lb in enumerate(labels)}
        label_next += len(labels)
        arr["lake_depth"][pidx] = 0.0
        arr["lake_label"][pidx] = -1
        arr["lake_depth"][pidx[keep]] = wd_[keep]
        arr["lake_label"][pidx[keep]] = np.array([remap[int(x)] for x in wl[keep]], arr["lake_label"].dtype)
        # discharge and receivers: the window's, in the planet's numbering
        arr["Q_m3s"][pidx] = w["Q_m3s"]
        rc = w["receiver"].astype(np.int64)
        arr["receiver"][pidx] = np.where(rc >= 0, pidx[np.clip(rc, 0, nwin - 1)], -1)
        spliced.append({"window": os.path.abspath(wd), "face": face, "i0": i0, "j0": j0, "nx": nx, "ny": ny,
                        "halo": halo, "clipped_cells": int((~inface).sum()), "lakes": len(labels), "lakes_dropped_at_blend": int(len(bad)),
                        "site": wm.get("site") or os.path.basename(os.path.dirname(os.path.abspath(wd)))})
    os.makedirs(out)
    for f in os.listdir(planet):
        if f.endswith(".npy") and f[:-4] in FIELDS:
            continue
        if f == "meta.json":
            continue
        os.symlink(os.path.abspath(os.path.join(planet, f)), os.path.join(out, f))
    for k, v in arr.items():
        np.save(os.path.join(out, k + ".npy"), v)
    meta["spliced"] = {"planet": os.path.abspath(planet), "windows": spliced}
    with open(os.path.join(out, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    for s in spliced:
        print(json.dumps(s))


if __name__ == "__main__":
    main(sys.argv[1:])
