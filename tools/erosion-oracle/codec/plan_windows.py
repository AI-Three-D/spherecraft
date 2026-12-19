"""Planet-wide L2 window plan: 11 x 11 windows a face (core 384 cells of N 4096, halo 64, the whole window inside the
face), those with land in their core, with their dominant landform (landforms.py).

  python plan_windows.py LANDFORM_DIR OUT.txt [MIN_LAND] [full]

full: the production grid, 12 x 12 windows a face whose cores reach the face's edges (windows cross them by their
halo; neighbours overlap by about 140 cells, where their detail is cross-faded), land counted over the whole window.

OUT lines as run_tied.sh reads them: NAME dir:x,y,z cls=CLASS land=SHARE face=F ci=I cj=J"""
import json, sys
import numpy as np
sys.path.insert(0, __file__.rsplit("/", 2)[0])
from oracle import sphere

c = np.load(f"{sys.argv[1]}/landform.npy")
names = json.load(open(f"{sys.argv[1]}/landform.json"))["names"]
min_land = float(sys.argv[3]) if len(sys.argv) > 3 else 0.05
full = len(sys.argv) > 4 and sys.argv[4] == "full"
N, core = 4096, 384
centres = np.round(np.linspace(192, N - 192, 12) if full else np.linspace(256, N - 256, 11)).astype(int)
span = 512 if full else core
out = []
for f in range(6):
    for cj in centres:
        for ci in centres:
            a = c[f, max(0, (cj - span // 2) // 4):(cj + span // 2) // 4, max(0, (ci - span // 2) // 4):(ci + span // 2) // 4]
            land = float((a > 0).mean())
            if land < min_land:
                continue
            cls = names[int(np.bincount(a[a > 0], minlength=len(names)).argmax())]
            x, y = (ci + 0.5) / N * 2 - 1, (cj + 0.5) / N * 2 - 1
            d = sphere.direction(f, np.array([x]), np.array([y])).reshape(3)
            out.append(f"w{f}{ci:04d}{cj:04d} dir:{d[0]:.6f},{d[1]:.6f},{d[2]:.6f} cls={cls} land={land:.2f} face={f} ci={ci} cj={cj}")
open(sys.argv[2], "w").write("\n".join(out) + "\n")
cl = [l.split()[2][4:] for l in out]
print(len(out), "windows", {k: cl.count(k) for k in sorted(set(cl))})
