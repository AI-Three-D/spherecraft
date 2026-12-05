import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, "tools/valley-lab/oracle")
from forcing import Forcing
from run import Terrain
from spawn_reference import DX, terrain_metrics
from watershed_teacher import regional_upland

root = Path("/private/tmp/spherecraft-spawn")
base = Terrain(Path("/private/tmp/spherecraft-oracle-fine/lakes.f32"), forcing=Forcing(regional_transport=True))
authority = root / "inner-parent/lakes.f32"
profile = json.loads((root / "spawn-fixed-water/stations.json").read_text())
line = np.array(profile["path"])
radius = (len(base.base) - 1) / 2 * base.dx
good = np.max(abs(line), axis=1) < radius - 2 * DX
chunks = np.where(np.diff(np.r_[False, good, False]))[0].reshape(-1, 2)
a, b = chunks[np.argmax(chunks[:,1]-chunks[:,0])]
route = line[a:b]+radius
step = DX // base.dx
out = root / "regional-trials-comparing"
out.mkdir(exist_ok=True)
s = 360
board = Image.new("RGB", (s * (len(sys.argv)-1), s*2+64), "#161616")
label = ImageDraw.Draw(board)
report = {}
surfaces = {}
for i, name in enumerate(sys.argv[1:]):
    if name == "proto":
        height = base.base.copy()
    else:
        bake = root/"massif"/f"{name}.npz"
        height,_ = regional_upland(bake, base, base.base.copy(), 1., spill_domain=authority,
                                  gradual_shores=True, smoothing_m=22.)
    report[name] = terrain_metrics(height[::step,::step], base.level[::step,::step], base.water[::step,::step], route)
    surfaces[name] = height
    for j, extent in enumerate((16_384, 8192)):
        m = round(extent / (base.dx * 2))
        c = len(height)//2
        sub = height[c-m:c+m+1,c-m:c+m+1]
        y, x = np.gradient(sub.astype(float), base.dx)
        lit = (.75 + .45 * x + .48 * y) / np.sqrt(1 + y*y + x*x)
        colour = np.uint8(np.clip(.08 + .88 * lit, 0., 1.)*255)
        image = np.repeat(colour[:,:,None], 3, axis=2)
        image[base.water[c-m:c+m+1,c-m:c+m+1]] = [78,101,101]
        board.paste(Image.fromarray(image).resize((s-4,s-4), Image.Resampling.LANCZOS), (i*s,j*(s+32)+28))
    m = report[name]
    label.text((i*s+3,2),name,fill="white")
    label.text((i*s+3,14), "Density %.3f  HI %.3f  Coherence %s" %
               (m["massifDrainageDensity"], m["hypsometricIntegral"], m["gullyDirectionCoherenceP90"]), fill="white")
first = list(surfaces)[0]
for k, values in surfaces.items():
    mask = ~base.water
    report[k]["surfaceVsFirstM"] = float(np.mean(abs(values[mask]-surfaces[first][mask])))
(out/"comparison.json").write_text(json.dumps(report,indent=2,allow_nan=False))
board.save(out/"comparison.jpg",quality=93)
