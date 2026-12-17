"""A short landscape evolution on a baked fine window (finish.c), then its water on the result.

  python finish_lab.py WINDOW_DIR LEVEL_DIR OUT_DIR [--years 20000] [--dt 50] ...

OUT_DIR gets ground.f32 (the finished ground), window.json (the window's, with the run's parameters), dz.f32 (the
change) and before/after maps; run water_lab.py on it for the water.
"""
from __future__ import annotations

import argparse
import ctypes as C
import json
import os
import shutil
import subprocess
import time

import numpy as np

import fsm
from water_lab import forcing, render

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, "libfinish.dylib")
if not os.path.exists(LIB) or os.path.getmtime(LIB) < os.path.getmtime(os.path.join(HERE, "finish.c")):
    subprocess.check_call(["cc", "-O2", "-shared", "-fPIC", "-o", LIB, os.path.join(HERE, "finish.c")])


class Params(C.Structure):
    _fields_ = [(k, C.c_double) for k in ("dt", "Ke", "m", "n", "Qc", "Kt", "D", "loss", "area", "dx", "eps", "pMfd", "qPow", "Dw")]


_lib = C.CDLL(LIB)
_f = np.ctypeslib.ndpointer(np.float32, flags="C")
_lib.finish_step.argtypes = [C.c_int32, C.c_int32, _f, _f, np.ctypeslib.ndpointer(np.uint8, flags="C"), _f, _f,
                             C.POINTER(Params), _f, _f, np.ctypeslib.ndpointer(np.float64, flags="C")]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("window")
    ap.add_argument("level")
    ap.add_argument("out")
    ap.add_argument("--years", type=float, default=20000)
    ap.add_argument("--dt", type=float, default=50)
    ap.add_argument("--Ke", type=float, default=0.02, help="bed erosion, m/yr at Q 1 m3/s and slope 1")
    ap.add_argument("--m", type=float, default=0.5)
    ap.add_argument("--n", type=float, default=1.0)
    ap.add_argument("--Qc", type=float, default=0.02, help="m3/s: discharge where a channel cuts at half its rate")
    ap.add_argument("--Kt", type=float, default=2.5e6, help="transport capacity, m3/yr per (m3/s x slope)")
    ap.add_argument("--D", type=float, default=0.01, help="hillslope creep, m2/yr")
    ap.add_argument("--Dw", type=float, default=0.0, help="m2/yr: sediment diffusion under standing water (deltas, lake floors)")
    ap.add_argument("--fsm-every", type=int, default=20)
    ap.add_argument("--qpow", type=float, default=4, help="sharpness of the channel head at Qc")
    ap.add_argument("--route-loss", type=float, default=0.0,
                    help="m/yr open water loses in the erosion's routing: 0 carries the level's water through every hollow, as the oracle routed it")
    ap.add_argument("--denud", type=float, default=5e-5, help="m/yr: the denudation of the catchments outside (the load rivers bring in)")
    a = ap.parse_args()
    F = forcing(a.window, a.level, quiet=True)
    z = F["z"].copy()
    W, n, area, cell = F["W"], F["n"], F["area"], F["cell"]
    runoff_s = (F["runoff"] / 3.15576e7).astype(np.float32)   # m^3/s per cell
    # a river entering brings its catchment's denudation: catchment area = Q / runoff
    src = (F["src"] / max(F["r"], 1e-3) * 3.15576e7 * a.denud).astype(np.float32)
    P = Params(dt=a.dt, Ke=a.Ke, m=a.m, n=a.n, Qc=a.Qc, Kt=a.Kt, D=a.D, loss=a.route_loss, area=area, dx=cell, eps=1e-4, pMfd=1.1, qPow=a.qpow, Dw=a.Dw)
    dz = np.zeros_like(z)
    Q = np.zeros_like(z)
    st = np.zeros(5)
    steps = int(round(a.years / a.dt))
    lv = None
    t0 = time.time()
    for k in range(steps):
        if k % a.fsm_every == 0:
            lv, _, _, _ = fsm.solve(z, F["outlet"], F["runoff"], a.route_loss, area)
            lv = np.ascontiguousarray(lv, np.float32)
        _lib.finish_step(n, n, z.ravel(), lv.ravel(), F["outlet"].ravel(), runoff_s.ravel(), src.ravel(), C.byref(P),
                         Q.ravel(), dz.ravel(), st)
        if k % 50 == 0 or k == steps - 1:
            print(f"{(k + 1) * a.dt:7.0f} yr  mean|dz| {st[0]:.3f} m  max cut {st[1]:.1f}  max fill {st[2]:.1f}  "
                  f"sediment out {st[3]:.0f} m3/yr  wet cells {int(st[4])}  ({time.time() - t0:.0f}s)", flush=True)
    os.makedirs(a.out, exist_ok=True)
    z.astype(np.float32).tofile(os.path.join(a.out, "ground.f32"))
    dz.astype(np.float32).tofile(os.path.join(a.out, "dz.f32"))
    W2 = dict(W, finish=dict(vars(a)), minM=float(z.min()), maxM=float(z.max()))
    json.dump(W2, open(os.path.join(a.out, "window.json"), "w"), indent=1)
    q = np.zeros_like(z)
    render(z, np.zeros_like(z), q, cell, os.path.join(a.out, "ground.png"))
    # the change: red cut, blue fill
    from PIL import Image
    t = np.clip(dz / 5, -1, 1)
    rgb = np.ones(z.shape + (3,))
    rgb[..., 1] = 1 - np.abs(t)
    rgb[..., 0] = np.where(t < 0, 1, 1 - t)
    rgb[..., 2] = np.where(t > 0, 1, 1 + t)
    Image.fromarray((rgb * 255).astype(np.uint8)[::-1]).resize((1024, 1024)).save(os.path.join(a.out, "dz.png"))
    print("written", a.out)


if __name__ == "__main__":
    main()
