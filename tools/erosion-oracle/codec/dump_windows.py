"""Dump windows' res (f32) and land (u8) for the JS page codec: python dump_windows.py ROOT[,ROOT] OUT_DIR"""
import json, os, sys
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import data as D
os.makedirs(sys.argv[2], exist_ok=True)
idx = []
for r in sys.argv[1].split(","):
    for d in D.windows(r):
        if not os.path.exists(d + "/h.npy"):
            continue
        w = D.load_window(d)
        k = w["name"].replace(":", "_").replace(",", "_")
        w["res"].astype(np.float32).tofile(f"{sys.argv[2]}/{k}.res.f32")
        w["land"].astype(np.uint8).tofile(f"{sys.argv[2]}/{k}.land.u8")
        idx.append(dict(key=k, name=w["name"], n=int(w["res"].shape[0])))
json.dump(idx, open(f"{sys.argv[2]}/index.json", "w"))
print(len(idx))
