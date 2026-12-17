"""ctypes wrapper of fsm.c: standing water by fill-spill-merge, and the flow over the filled surface."""
from __future__ import annotations

import ctypes as C
import os
import subprocess

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, "libfsm.dylib")
if not os.path.exists(LIB) or os.path.getmtime(LIB) < os.path.getmtime(os.path.join(HERE, "fsm.c")):
    subprocess.check_call(["cc", "-O2", "-shared", "-fPIC", "-o", LIB, os.path.join(HERE, "fsm.c")])
_lib = C.CDLL(LIB)
_f = np.ctypeslib.ndpointer(np.float32, flags="C")
_u8 = np.ctypeslib.ndpointer(np.uint8, flags="C")
_i32 = np.ctypeslib.ndpointer(np.int32, flags="C")
_lib.fsm_solve.argtypes = [C.c_int32, C.c_int32, _f, _u8, _f, _f, C.c_double, _f, _i32, _i32, _i32]
_lib.fsm_flow.argtypes = [C.c_int32, C.c_int32, _f, _u8, _f, _u8, _f, C.c_double, _i32, _f]


def _per_cell(loss, shape):
    """loss: m/yr, a number or one per cell."""
    return np.ascontiguousarray(np.broadcast_to(np.asarray(loss, np.float32), shape), np.float32).ravel()


def solve(z, outlet, runoff, loss, area):
    """Water level per cell (-inf dry), owner node, leaf, stats (nodes, leaves, nodes with water)."""
    ny, nx = z.shape
    z = np.ascontiguousarray(z, np.float32)
    level = np.empty(z.size, np.float32)
    node = np.empty(z.size, np.int32)
    leaf = np.empty(z.size, np.int32)
    stats = np.zeros(4, np.int32)
    _lib.fsm_solve(nx, ny, z.ravel(), np.ascontiguousarray(outlet, np.uint8).ravel(),
                   np.ascontiguousarray(runoff, np.float32).ravel(), _per_cell(loss, z.shape), area, level, node, leaf, stats)
    return level.reshape(ny, nx), node.reshape(ny, nx), leaf.reshape(ny, nx), stats


def flow(surface, outlet, runoff, wet, loss, area):
    """Receiver (flat index, -1 at outlets) and discharge (m^3/yr) over the water-filled surface."""
    ny, nx = surface.shape
    rcv = np.empty(surface.size, np.int32)
    q = np.empty(surface.size, np.float32)
    _lib.fsm_flow(nx, ny, np.ascontiguousarray(surface, np.float32).ravel(), np.ascontiguousarray(outlet, np.uint8).ravel(),
                  np.ascontiguousarray(runoff, np.float32).ravel(), np.ascontiguousarray(wet, np.uint8).ravel(), _per_cell(loss, surface.shape), area, rcv, q)
    return rcv.reshape(ny, nx), q.reshape(ny, nx)
