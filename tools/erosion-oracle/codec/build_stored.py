"""An export with the stored level below L1 (detail.json + detail.bin, core/world/terrain-generator/storedDetailCache.js):
the files of an existing export linked, plus the stored level from tied L2 windows.

  python build_stored.py BASE_EXPORT NEW_NAME ROOT[,ROOT] [PRED_DIR|-] [step=2]

Each window's res (L2 - L1 upsampled, metres) is weighted by its distance from its own edge (0 over the outer 16
cells, full 80 cells in: the rim is held to the parent there) and overlapping windows are averaged, so neighbours
cross-fade where they overlap. PRED_DIR: a codec's decoded res per window (NAME.npy, the window's core) instead of the
oracle's own (the core then fades over its outer 16 cells). Cells outside the window's face are left to that face's own
windows. The result is quantised to `step` metres and coded in pages of 64 x 64 cells with a 2-cell apron
(buildStoredDetail.mjs)."""
import json, os, subprocess, sys, tempfile
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
GAME = os.path.abspath(os.path.join(HERE, "../game-data"))
N, P, A = 4096, 64, 2
S, T = P + 2 * A, N // P
EDGE, RAMP = 16, 64


def windows(root):
    import glob
    return sorted(d for d in glob.glob(f"{root}/sites/*/L2") if os.path.exists(f"{d}/meta.json") and os.path.exists(f"{d}/h.npy"))


def sources(roots, pred):
    for r in roots:
        for d in windows(r):
            m = json.load(open(f"{d}/meta.json"))["region"]
            n, hal = m["nx"], m["halo"]
            name = os.path.basename(os.path.dirname(d))
            ld = lambda k: np.load(f"{d}/{k}.npy").reshape(n, n)
            land = ld("ocean") == 0
            if pred is None:
                res = np.where(land, ld("h") - ld("target"), 0.0).astype(np.float32)
                i0, j0 = m["i0"], m["j0"]
            else:
                p = f"{pred}/{name}.npy"
                if not os.path.exists(p):
                    continue
                c = slice(hal, n - hal)
                res = np.where(land[c, c], np.load(p), 0.0).astype(np.float32)
                i0, j0, n = m["i0"] + hal, m["j0"] + hal, n - 2 * hal
            k = np.arange(n)
            edge = np.minimum(k, n - 1 - k)
            if pred is None:
                ramp = np.clip((edge - EDGE) / RAMP, 0, 1)
            else:
                ramp = np.clip(edge / EDGE, 0, 1)
            yield m["face"], i0, j0, res, np.outer(ramp, ramp).astype(np.float32)


def main():
    base, name, roots = sys.argv[1], sys.argv[2], sys.argv[3].split(",")
    rest = sys.argv[4:]
    pred = rest[0] if rest and "=" not in rest[0] and rest[0] != "-" else None
    opts = dict(a.split("=", 1) for a in rest if "=" in a)
    step = float(opts.get("step", 2))
    acc, wsum = {}, {}
    nwin = 0
    for face, i0, j0, res, w in sources(roots, pred):
        nwin += 1
        if face not in acc:
            acc[face], wsum[face] = np.zeros((N, N), np.float32), np.zeros((N, N), np.float32)
        n = res.shape[0]
        a0, b0 = max(0, i0), max(0, j0)
        a1, b1 = min(N, i0 + n), min(N, j0 + n)
        acc[face][b0:b1, a0:a1] += (res * w)[b0 - j0:b1 - j0, a0 - i0:a1 - i0]
        wsum[face][b0:b1, a0:a1] += w[b0 - j0:b1 - j0, a0 - i0:a1 - i0]
    table = np.full((6, T, T), -1, np.int32)
    pages = []
    idx = np.arange(-A, P + A)
    for face in sorted(acc):
        val = np.divide(acc[face], wsum[face], out=np.zeros_like(acc[face]), where=wsum[face] > 0)
        q = np.round(val / step).astype(np.int32)
        covered = (wsum[face] > 0).reshape(T, P, T, P).any((1, 3))
        for pj, pi in zip(*np.nonzero(covered)):
            rows = np.clip(pj * P + idx, 0, N - 1)
            cols = np.clip(pi * P + idx, 0, N - 1)
            table[face, pj, pi] = len(pages)
            pages.append(q[np.ix_(rows, cols)])
    out = f"{GAME}/{name}"
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(f"{GAME}/{base}"):
        if not f.startswith("detail.") and f != "oracle.json" and not os.path.lexists(f"{out}/{f}"):
            os.symlink(os.path.realpath(f"{GAME}/{base}/{f}"), f"{out}/{f}")
    meta = json.load(open(f"{GAME}/{base}/oracle.json"))
    if os.path.islink(f"{out}/oracle.json"):
        os.remove(f"{out}/oracle.json")
    # the export's own oracle.json says it has a stored level (planetCutPreview.js only then asks for it)
    json.dump({**meta, "stored": "detail.json"}, open(f"{out}/oracle.json", "w"), indent=1)
    with tempfile.TemporaryDirectory() as tmp:
        table.tofile(f"{tmp}/table.i32")
        (np.stack(pages) if pages else np.zeros((0, S, S), np.int32)).astype(np.int32).tofile(f"{tmp}/pages.i32")
        json.dump(dict(format="oracle-stored-detail-v2", radius=meta["radius"], N=N, P=P, apron=A, step=step,
                       pages=len(pages), windows=nwin, source=[os.path.abspath(r) for r in roots],
                       decoded=os.path.abspath(pred) if pred else "oracle"), open(f"{tmp}/meta.json", "w"), indent=1)
        subprocess.run(["node", f"{HERE}/buildStoredDetail.mjs", tmp, out], check=True)
    print(name, nwin, "windows", len(pages), "pages")


if __name__ == "__main__":
    main()
