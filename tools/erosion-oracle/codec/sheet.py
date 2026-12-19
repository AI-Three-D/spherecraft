"""Hillshade sheet of one window: python sheet.py OUT.png TITLE=path.npy|f32[:n] ... (core grids, same size; 50 m)."""
import sys
import numpy as np
from PIL import Image, ImageDraw


def shade(h, dx=50.27, z=2.0):
    gy, gx = np.gradient(h, dx)
    l = np.array([-1, -1, 1.2]); l = l / np.linalg.norm(l)
    n = np.stack([-gx * z, -gy * z, np.ones_like(h)]); n /= np.linalg.norm(n, axis=0)
    s = np.clip((n * l[:, None, None]).sum(0), 0, 1)
    return (np.clip(s, 0, 1) ** 0.8 * 255).astype(np.uint8)


def load(p, n=None):
    if p.endswith(".f32"):
        a = np.fromfile(p, np.float32); m = int(round(np.sqrt(a.size)))
        a = a.reshape(m, m)
        return a[:n, :n] if n else a
    a = np.load(p)
    if a.ndim == 1:
        m = int(round(np.sqrt(a.size))); a = a.reshape(m, m)
    return a


if __name__ == "__main__":
    out, items = sys.argv[1], [a.split("=", 1) for a in sys.argv[2:]]
    ims = []
    n = None
    for t, p in items:
        a = load(p, n)
        if n is None:
            n = a.shape[0]
        im = Image.fromarray(shade(a)).convert("RGB")
        ImageDraw.Draw(im).text((6, 4), t, fill=(255, 40, 40))
        ims.append(im)
    W = Image.new("RGB", (n * len(ims) + 4 * (len(ims) - 1), n), "white")
    for k, im in enumerate(ims):
        W.paste(im, (k * (n + 4), 0))
    W.save(out)
