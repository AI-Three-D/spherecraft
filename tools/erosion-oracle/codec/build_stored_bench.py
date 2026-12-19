"""Timing export: stored pages around the bench sites (tileStageBench.mjs), filled with real pages of another stored
export (content does not change the cost). python build_stored_bench.py FROM_EXPORT NEW_NAME SITES_JSON [BLOCK=6]"""
import gzip, json, os, sys
import numpy as np
GAME = os.path.abspath(os.path.join(os.path.dirname(__file__), "../game-data"))
src, name, sites = sys.argv[1], sys.argv[2], json.load(open(sys.argv[3]))
B = int(sys.argv[4]) if len(sys.argv) > 4 else 6
m = json.load(open(f"{GAME}/{src}/detail.json"))
N, P, A = m["N"], m["P"], m["apron"]; T, S = N // P, P + 2 * A
raw = gzip.open(f"{GAME}/{src}/detail.bin.gz").read()
pages_src = np.frombuffer(raw[6 * T * T * 4:], np.float32).reshape(-1, S, S)
out = f"{GAME}/{name}"; os.makedirs(out, exist_ok=True)
for f in os.listdir(f"{GAME}/{src}"):
    if not f.startswith("detail.") and not os.path.lexists(f"{out}/{f}"):
        os.symlink(os.path.realpath(f"{GAME}/{src}/{f}"), f"{out}/{f}")
table = np.zeros((6, T, T), np.uint32); pages = []
for s in sites:
    ci, cj = int(s["u"] * T), int(s["v"] * T)
    for pj in range(max(0, cj - B // 2), min(T, cj + B // 2 + 1)):
        for pi in range(max(0, ci - B // 2), min(T, ci + B // 2 + 1)):
            if not table[s["face"], pj, pi]:
                pages.append(pages_src[len(pages) % len(pages_src)]); table[s["face"], pj, pi] = len(pages)
with gzip.open(f"{out}/detail.bin.gz", "wb", compresslevel=6) as g:
    g.write(table.tobytes() + b"".join(p.tobytes() for p in pages))
json.dump({**m, "pages": len(pages), "decoded": f"bench fill from {src}"}, open(f"{out}/detail.json", "w"), indent=1)
print(name, len(pages), "pages")
