"""A test export with a stored level below L1: the files of an existing export linked, plus detail.json and
detail.bin.gz (planetCutPreview.js loadStoredDetail) from windows' res (truth or a codec's decoding).

  python build_stored.py BASE_EXPORT NEW_NAME ROOT[,ROOT] [PRED_DIR] [P=64]

PRED_DIR: decoded res per window (NAME.npy, train.py / codecs); without it the oracle's own res (truth). Only pages whose
cells and 2-cell apron lie inside a window's core are stored (an experiment covers windows, not the planet)."""
import gzip, json, os, sys
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import data as D

GAME = os.path.abspath(os.path.join(os.path.dirname(__file__), "../game-data"))
base, name, roots = sys.argv[1], sys.argv[2], sys.argv[3].split(",")
pred = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] != "-" else None
P, A, N = 64, 2, 4096
S = P + 2 * A
T = N // P
out = f"{GAME}/{name}"
os.makedirs(out, exist_ok=True)
for f in os.listdir(f"{GAME}/{base}"):
    if f.startswith("detail."):
        continue
    dst = f"{out}/{f}"
    if not os.path.lexists(dst):
        os.symlink(os.path.realpath(f"{GAME}/{base}/{f}"), dst)
table = np.zeros((6, T, T), np.uint32)
pages = []
for r in roots:
    for d in D.windows(r):
        if not os.path.exists(d + "/h.npy"):
            continue
        w = D.load_window(d)
        res = w["res"] if pred is None else (np.load(f"{pred}/{w['name']}.npy") if os.path.exists(f"{pred}/{w['name']}.npy") else None)
        if res is None:
            continue
        res = np.where(w["land"], res, 0.0).astype(np.float32)
        n = res.shape[0]
        i0, j0, f = w["i0"], w["j0"], w["face"]
        for pj in range(max(0, (j0 + A + P - 1) // P), min(T, (j0 + n - A) // P)):
            for pi in range(max(0, (i0 + A + P - 1) // P), min(T, (i0 + n - A) // P)):
                x0, y0 = pi * P - A - i0, pj * P - A - j0
                if x0 < 0 or y0 < 0 or x0 + S > n or y0 + S > n or table[f, pj, pi]:
                    continue
                pages.append(res[y0:y0 + S, x0:x0 + S].copy())
                table[f, pj, pi] = len(pages)
blob = table.tobytes() + b"".join(p.tobytes() for p in pages)
with gzip.open(f"{out}/detail.bin.gz", "wb", compresslevel=6) as g:
    g.write(blob)
meta = json.load(open(f"{GAME}/{base}/oracle.json"))
json.dump(dict(format="oracle-stored-detail-v1", radius=meta["radius"], N=N, P=P, apron=A, pages=len(pages),
               source=[os.path.abspath(r) for r in roots], decoded=os.path.abspath(pred) if pred else "truth"),
          open(f"{out}/detail.json", "w"), indent=1)
print(name, len(pages), "pages")
