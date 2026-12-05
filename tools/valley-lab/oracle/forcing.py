"""Spatially correlated geology and an age-indexed storm history for the oracle."""
from dataclasses import dataclass

import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates, minimum_filter, shift


STORM_YEARS = 64_000
_beds = np.random.default_rng(49514)
_bed_edges = -12_000 + np.r_[0, np.cumsum(_beds.uniform(8, 66, 900))]
_bed_resistance = _beds.uniform(-1.3, .85, _bed_edges.size - 1)
_bed_heights = np.column_stack((_bed_edges[:-1] + 2, _bed_edges[1:] - 2)).ravel()
_bed_values = np.repeat(_bed_resistance, 2)


def coordinates(shape, spacing):
    offset = (shape[0] - 1) * .5 * spacing
    axis = np.arange(shape[0]) * spacing - offset
    return axis[None, :], axis[:, None]


def field(x, y, spacing, seed):
    """Sample the same centred lattice on the parent and nested grids."""
    tx, ty = np.broadcast_arrays(x / spacing, y / spacing)
    lx, ly = int(np.floor(tx.min())) - 2, int(np.floor(ty.min())) - 2
    hx, hy = int(np.ceil(tx.max())) + 3, int(np.ceil(ty.max())) + 3
    ix = np.arange(lx, hx, dtype=np.int64)[None, :].astype(np.uint32)
    iy = np.arange(ly, hy, dtype=np.int64)[:, None].astype(np.uint32)
    hashed = (ix * np.uint32(0x9E3779B1)) ^ (iy * np.uint32(0x85EBCA77)) ^ np.uint32(seed)
    hashed ^= hashed >> 16
    hashed *= np.uint32(0x7FEB352D)
    hashed ^= hashed >> 15
    hashed *= np.uint32(0x846CA68B)
    hashed ^= hashed >> 16
    lattice = hashed.astype(float) * (2. / 2**32) - 1
    return map_coordinates(lattice, [ty - ly, tx - lx], order=3, prefilter=False)


@dataclass(frozen=True)
class Forcing:
    geology: float = 0.
    initial_relief: float = 0.
    uplift_contrast: float = 0.
    seed: int = 5501
    uplift_by_relief: bool = False
    layered_rock: bool = True
    regional_transport: bool = False

    def apply(self, terrain, raw, sedimentary):
        x, y = coordinates(raw.shape, terrain.dx)

        def sample(metres, offset):
            return field(x, y, metres, self.seed + offset)

        if self.geology or self.uplift_contrast:
            broad = sample(1950, 3)
        if self.geology:
            soil = sample(420, 19)
            # Weathering provinces, an elongated fracture fabric, and discrete hard outcrops.
            fracture = field(.83*x + .55*y, (-.55*x + .83*y) * 3.6, 690, self.seed + 37)
            joints = np.exp(-((fracture - .10) / .145)**2) * np.clip(soil + .55, 0, 1)
            knobs = np.clip((sample(160, 73) - .17) * 3., 0, 1) if terrain.dx <= 64 else 0
            contrast = 1.25 * broad + .95 * soil + 1.7 * joints - 1.05 * knobs
            terrain.erodibility *= np.exp(self.geology * contrast)
            # Dipping strata interrupted by a displaced block. Bed resistance depends on
            # which layer is exposed, so retreat can leave durable ribs and short ledges.
            if self.layered_rock:
                offset = (.095*x - .067*y + 130 * broad
                          + 48 * np.tanh((x + .68*y + 370 * soil) / 100.))
                terrain.strata_offset = offset.astype(np.float32)
                terrain.strata_strength = (self.geology * (.18 + .82 * sedimentary)).astype(np.float32)
        if self.initial_relief:
            slope = np.hypot(*np.gradient(raw.astype(float), terrain.dx))
            # Short-wavelength inherited blocks and talus. The broader band is also
            # sampled on the parent, while short wavelengths are resolved on the nest.
            texture = .62 * np.tanh(2.2 * sample(155, 229))
            if terrain.dx <= 32:
                texture += .36 * np.tanh(2.6 * sample(48, 251))
            away_from_water = np.clip((raw - terrain.floor) / 26, 0, 1)
            mask = np.clip((slope - .09) / .50, .12, 1) * away_from_water * terrain.active
            terrain.base += self.initial_relief * texture * mask
        if self.uplift_contrast:
            if self.uplift_by_relief:
                radius = round(1600 / terrain.dx)
                local_base = gaussian_filter(minimum_filter(raw, size=2 * radius + 1), 130 / terrain.dx)
                amplitude = np.clip((raw - local_base - 110) / 560, 0, 1)
            else:
                amplitude = np.clip((raw - terrain.sea - 30) / 650, 0, 1)
            regional = .50 + .37 * np.tanh(2 * broad) + .13 * np.tanh(2 * sample(850, 167))
            terrain.uplift += self.uplift_contrast * amplitude * regional

        if self.regional_transport:
            # Relief and exposed bedrock vary at fixed metric scales across the nest.
            broad_height = gaussian_filter(raw.astype(float), 640 / terrain.dx)
            relief = np.sqrt(gaussian_filter((raw - broad_height)**2, 640 / terrain.dx))
            rugged = relief / (relief + 90)
            competence = np.clip(1.35 - terrain.erodibility, 0, 1)
            terrain.relief = relief
            terrain.erodibility *= 1.18 - .66 * rugged
            terrain.creep_scale = (.65 + .85 * (1 - rugged)) * (1.3 - .55 * competence)
            terrain.critical_slope = .65 + .37 * competence + .12 * rugged


def layer_factor(elevation, offset, strength):
    # Unequal beds of varying resistance, in stratigraphic metres. Exposed
    # material follows the uplifted rock column.
    return np.exp(strength * np.interp(elevation - offset, _bed_heights, _bed_values))


def redistribute_rain(rain, height, spacing, wind_radians, strength):
    """Redistribute epoch rainfall across windward slopes and lee shadows."""
    surface = gaussian_filter(height, 480 / spacing)
    wind_y, wind_x = np.sin(wind_radians), np.cos(wind_radians)

    def upwind(values, distance):
        return shift(values, (wind_y * distance / spacing, wind_x * distance / spacing),
                     order=1, mode="nearest", prefilter=False)

    # Broad upslope condensation is advected before falling. A taller
    # upstream barrier reduces the moisture available on the lee slope.
    lift = (surface - upwind(surface, 1350)) / 1350
    lift = upwind(lift, 600)
    barrier = np.maximum(upwind(surface, 2800), upwind(surface, 5400))
    shadow = np.maximum(barrier - surface, 0.) / 850
    multiplier = np.exp(strength * (np.tanh(lift / .21) - .8 * np.tanh(shadow)))
    weighted = rain * multiplier
    total = weighted.sum()
    if total > 0:
        weighted *= rain.sum() / total
    return weighted


class StormHistory:
    """Coarse climate epochs, resolving runoff intensity without individual storm events."""

    def __init__(self, terrain, years, seed):
        self.x, self.y = coordinates(terrain.base.shape, terrain.dx)
        self.base = terrain.rain.copy()
        n = (years + STORM_YEARS - 1) // STORM_YEARS
        rng = np.random.default_rng(seed + 911)
        self.amplitudes = np.exp(rng.normal(0, .71, n))
        self.tracks = rng.uniform([-.7, -1.3, -np.pi, 1800, 3100],
                                  [.7, 1.3, np.pi, 4200, 8800], (n, 5))
        self.normalizer = np.zeros_like(self.base)
        for i in range(n):
            duration = min(STORM_YEARS, years - i * STORM_YEARS)
            self.normalizer += self.pattern(i) * (duration / years)
        self.current = -1

    def pattern(self, index):
        px, py, direction, short, long = self.tracks[index]
        ca, sa = np.cos(direction), np.sin(direction)
        across = self.x * ca + self.y * sa
        along = self.y * ca - self.x * sa
        band = np.sin(across / short + px + .43 * np.sin(along / long + py))
        return self.amplitudes[index] * np.exp(.84 * band)

    def seek(self, age, rain):
        index = age // STORM_YEARS
        if index == self.current:
            return False
        self.current = index
        rain[:] = self.base * self.pattern(index) / self.normalizer
        return True
