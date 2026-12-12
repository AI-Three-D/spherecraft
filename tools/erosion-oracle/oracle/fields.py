"""World-anchored fields shared by every level.

Each field is a function of world position only, with octaves added as the grid gets finer, so a child level
sees exactly its parent's field plus finer detail. A student can evaluate the same functions at runtime.
"""
from __future__ import annotations

import math

import numpy as np

from . import core

ROCK_SEED = 7
ROCK_WAVELENGTH = 16000.0
ROCK_GAIN = 0.55
ROCK_SCALE = 2.2

ROUGH_SEED = 18
ROUGH_GAIN = 0.6

STRENGTH_SEED = 23
STRENGTH_WAVELENGTH = 1000.0
STRENGTH_GAIN = 0.75
STRENGTH_AMP = 0.45


def octaves_for(wavelength, dx, min_cells=2.0):
    """Number of octaves (wavelength, wavelength/2, ...) that stay at or above min_cells * dx."""
    return max(1, int(math.floor(math.log2(max(wavelength / (min_cells * dx), 1.0)))) + 1)


def rock(xyz, dx):
    """Rock erodibility field in [-1, 1]: +1 soft and erodible, -1 hard and resistant."""
    O = octaves_for(ROCK_WAVELENGTH, dx)
    n = core.noise3(xyz, ROCK_WAVELENGTH, O, ROCK_GAIN, ROCK_SEED) * (1.0 - ROCK_GAIN ** O)
    return np.clip(n * ROCK_SCALE, -1.0, 1.0)


def roughness(xyz, dx, amplitude, top_wavelength):
    """Initial-condition roughness for a level: band from top_wavelength down to 2 dx (m)."""
    O = octaves_for(top_wavelength, dx)
    return amplitude * core.noise3(xyz, top_wavelength, O, ROUGH_GAIN, ROUGH_SEED + int(round(math.log2(dx))))


def strength(xyz, dx):
    """Hillslope-scale rock strength, relative (about +-0.2 rms, clipped to +-0.45): wavelengths from 1 km down to
    2 dx with a flat (gain 0.75) spectrum, as joints, beds and weathering vary at every scale. It scales the
    threshold slope by (1 + s) and erodibility by exp(-s). Zero where the grid cannot hold 1 km (level 0)."""
    O = int(math.floor(math.log2(STRENGTH_WAVELENGTH / (2.0 * dx)))) + 1 if STRENGTH_WAVELENGTH >= 2.0 * dx else 0
    if O <= 0:
        return np.zeros(xyz.shape[0])
    n = core.noise3(xyz, STRENGTH_WAVELENGTH, O, STRENGTH_GAIN, STRENGTH_SEED)
    raw = n * (1.0 - STRENGTH_GAIN ** O) / (1.0 - STRENGTH_GAIN)   # plain octave sum: nests across levels
    return np.clip(STRENGTH_AMP * raw, -0.45, 0.45)
