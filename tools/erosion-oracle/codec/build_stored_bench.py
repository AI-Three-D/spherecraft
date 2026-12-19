"""Timing export: stored pages (v2) around the bench sites (tools/perf/tileStageBench.mjs), filled with real coded pages
of another stored export (content does not change the cost).
python build_stored_bench.py FROM_EXPORT NEW_NAME SITES_JSON [BLOCK=6]"""
import json, os, sys
import numpy as np
GAME = os.path.abspath(os.path.join(os.path.dirname(__file__), "../game-data"))
src, name, sites = sys.argv[1], sys.argv[2], json.load(open(sys.argv[3]))
B = int(sys.argv[4]) if len(sys.argv) > 4 else 6
m = json.load(open(f"{GAME}/{src}/detail.json"))
T = m["N"] // m["P"]
raw = open(f"{GAME}/{src}/detail.bin", "rb").read()
tb = 6 * T * T * 4
offsets = np.frombuffer(raw[tb:tb + (m["pages"] + 1) * 4], np.uint32)
codes = raw[tb + (m["pages"] + 1) * 4:]
src_codes = [codes[offsets[k]:offsets[k + 1]] for k in range(m["pages"])]
out = f"{GAME}/{name}"
os.makedirs(out, exist_ok=True)
for f in os.listdir(f"{GAME}/{src}"):
    if not f.startswith("detail.") and f != "oracle.json" and not os.path.lexists(f"{out}/{f}"):
        os.symlink(os.path.realpath(f"{GAME}/{src}/{f}"), f"{out}/{f}")
table = np.full((6, T, T), -1, np.int32)
pages = []
for s in sites:
    ci, cj = int(s["u"] * T), int(s["v"] * T)
    for pj in range(max(0, cj - B // 2), min(T, cj + B // 2 + 1)):
        for pi in range(max(0, ci - B // 2), min(T, ci + B // 2 + 1)):
            if table[s["face"], pj, pi] < 0:
                table[s["face"], pj, pi] = len(pages)
                pages.append(src_codes[len(pages) % len(src_codes)])
off = np.zeros(len(pages) + 1, np.uint32)
off[1:] = np.cumsum([len(c) for c in pages])
ometa = json.load(open(f"{GAME}/{src}/oracle.json"))
json.dump({**ometa, "stored": "detail.json"}, open(f"{out}/oracle.json", "w"), indent=1)
open(f"{out}/detail.bin", "wb").write(table.tobytes() + off.tobytes() + b"".join(pages))
json.dump({**m, "pages": len(pages), "decoded": f"bench fill from {src}"}, open(f"{out}/detail.json", "w"), indent=1)
print(name, len(pages), "pages")
