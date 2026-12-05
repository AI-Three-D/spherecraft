# Does ridge sinuosity read only sub-64 m detail? Low-pass real crops to a coarser process
# scale (block mean + bilinear back up) and re-measure with Codex's own metric.
import json, sys, time
from pathlib import Path
import numpy as np
from scipy.ndimage import gaussian_filter, minimum_filter, zoom
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools/valley-lab/oracle"))
from spawn_reference import ridge_sinuosity, DX
root = Path("/private/tmp/spherecraft-spawn")
def load(folder, key):
    data = json.loads((folder/"metrics.json").read_text())["series"][key]["render"]
    size, pitch = data["size"], data["spacing"]
    return np.array(np.memmap(folder/f"{key}.f32", "<f4", "r", shape=(size, size, 5))[::DX//pitch, ::DX//pitch, 0], dtype=float)
def score(z):
    smooth = gaussian_filter(z, 48./DX)
    regional = gaussian_filter(minimum_filter(smooth, size=2*round(2400./DX)+1), 390./DX)
    massif = gaussian_filter(z - regional, 180./DX) > 220.
    return ridge_sinuosity(smooth, massif, DX)
def coarsen(z, cell):
    f = cell // DX
    n = (len(z)//f)*f
    b = z[:n, :n].reshape(n//f, f, n//f, f).mean(axis=(1, 3))
    return zoom(b, f, order=1)
out = {}
for key in sys.argv[1:]:
    folder, name = key.split(":")
    z = load(root/folder, name)
    row = {}
    for cell in (32, 64, 128):
        t = time.time()
        zz = z if cell == 32 else coarsen(z, cell)
        row[f"{cell}m"] = score(zz)
        print(name, cell, row[f"{cell}m"], f"{time.time()-t:.1f}s", flush=True)
    out[name] = row
print(json.dumps(out))
