"""Curvature-driven bank undercutting control before the sediment-fill pass."""
import numpy as np
from scipy.ndimage import gaussian_filter

from floor import along_channel, drainage, outlet_protection


def retreat(terrain, surface, years, dt=4_000):
    """Advance outer-bank erosion on the routed bed, rerouting after every step."""
    base = surface.copy()
    _, _, receiver, order = drainage(terrain, surface)
    protected = outlet_protection(terrain, receiver, order).ravel()
    pitch, n = terrain.dx, surface.shape[0]
    nodes = np.arange(base.size, dtype=np.int32)
    coordinates = np.column_stack(np.divmod(nodes, n)).astype(float)
    z = base.ravel()
    erodibility = terrain.erodibility.ravel()
    for age in range(0, years, dt):
        h = gaussian_filter(base, 22 / pitch)
        filled, area, out, _ = drainage(terrain, h)
        grade, down = along_channel(filled, out, pitch, span=128)
        selected = (area >= 2.5e6) & (grade > .0005) & (grade < .06) & ~protected
        count = np.flatnonzero(selected)
        main_area = np.zeros_like(area)
        np.maximum.at(main_area, out[count], area[count])
        donors = count[main_area[out[count]] == area[count]]
        previous = nodes.copy()
        previous[out[donors]] = donors
        upstream = count.copy()
        for _ in range(round(128 / pitch)):
            upstream = previous[upstream]
        arrive = coordinates[count] - coordinates[upstream]
        depart = coordinates[down[count]] - coordinates[count]
        length_in = np.linalg.norm(arrive, axis=1)
        length_out = np.linalg.norm(depart, axis=1)
        turn = arrive[:, 1] * depart[:, 0] - arrive[:, 0] * depart[:, 1]
        curvature = turn / np.maximum(1, .5 * (length_in + length_out) * length_in * length_out * pitch)
        # Quantize the side to a neighbouring cell after measuring bend direction
        # over a real 128 m reach on each side.
        normal = np.stack((-depart[:, 1], depart[:, 0]), axis=1)
        side = np.rint(np.sign(curvature)[:, None] * normal / np.maximum(1, length_out[:, None])).astype(int)
        bank_pos = coordinates[count].astype(int) + side
        bank_pos = np.clip(bank_pos, 0, n - 1)
        bank = bank_pos[:, 0] * n + bank_pos[:, 1]
        clearance = z[bank] - z[count]
        # A curvature-dependent retreat rate cuts only at existing bank toes.
        # Resistant banks slow the lateral flux. The local active depth and
        # grid footprint convert horizontal retreat into removed thickness.
        coeff = 8e-6 * erodibility[bank]
        speed = coeff * area[count] * grade[count] * abs(curvature)
        depth = np.clip(1.1 + .4 * np.log1p(area[count] / 1e6), 1.1, 3.2)
        cap = np.maximum(clearance - .55, 0)
        take = np.minimum(cap, min(dt, years - age) * speed * depth / pitch)
        take[protected[bank] | (length_in < 32 / pitch) | (curvature == 0)] = 0
        removal = np.zeros_like(z)
        np.maximum.at(removal, bank, take)
        z -= removal
    terrain.constrain(base)
    return base
