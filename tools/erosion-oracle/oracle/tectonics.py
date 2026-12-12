"""The planet's tectonic and rock history: what the erosion works on, varied at every scale.

World-anchored functions of position only (like fields.py), so every level and a runtime student see the same
provinces, with finer octaves where the grid can hold them:

- planet (60-150 km): orogenic belts (ridged, warped noise) and their age. A young belt rises for the whole run and
  stays jagged; an old one stops early and wears down to rounded mountains and broad valleys.
- regional (30-150 km): swells, the slow broad uplift of the land between belts, at two scales so uplands and
  lowlands alternate inside a region, and when it ended. Where it ended long ago the valleys have widened into
  broad, shallow forms; where it goes on they are still cutting. Minor ranges: lines of hills and mountains between
  the belts (fault blocks, old ranges lifted again), in segments, each with its own age.
- macro (9-30 km): hill country: the land between belts never quite stops rising (the rebound of what is worn
  away, slow warping), at a rate that varies at 9-22 km, so hills, rolling ground and small lowlands alternate and
  no plain is much more than 10-15 km across (the owner's limit). Plateaus (flat-lying strata lifted as a block late
  in the history, at a time that varies: young ones keep tables between the canyons at their edges, older ones are
  cut into mesas and buttes), domes (uplands lifted late: hill masses rising out of the lowlands), basins (sinking
  slowly, filled with sediment: plains, intermontane in size), and rock domains (crystalline, sedimentary, soft).
  Every scale is in metres on the ground, not a share of the planet, so a bigger planet has more provinces of the
  same size.
- meso (0.5-8 km): rock hardness and uplift vary inside a province; a belt's folded rock in bands along its axis
  (hard ridges and soft valleys: ridge-and-valley ground, trellis drainage); intrusions (hard bodies that are left
  standing as knobs and inselbergs); bedding (hard and soft beds in the rock's own frame, so a canyon wall steps)
  where the rock is sedimentary.

Rock hardness drives every process parameter at once (erodibility, threshold slope, hillslope diffusion, lateral
erosion of river banks, deposition), so landform follows rock and history instead of one setting for the planet.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from . import climate, core

NOISE_STD = 0.165   # core.noise3's standard deviation (any wavelength, 2-4 octaves)
LATERAL = 0.5       # lateral bank erosion relative to the river's incision capacity, before rock hardness


def _nz(xyz, wavelength, octaves, seed):
    return core.noise3(xyz, wavelength, octaves, 0.5, seed) / NOISE_STD


def _smooth(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _octaves(wavelength, dx, top=4):
    """Octaves of a field from wavelength down to 2 dx, at most top."""
    return max(1, min(top, int(math.floor(math.log2(max(wavelength / (2.0 * dx), 1.0)))) + 1))


PENEPLAIN_M = 250.0
SWELL = 1.0         # a full swell's uplift rate, relative to u_upland (t18, the owner's choice on 2026-12-10 for its
                    # variety; 0.3 made the gentler t19, whose swells' land was less steep at L1)
CRATON = 0.1        # uplift of land without a swell or hills, relative to u_upland
HILLS = 0.5         # hill country's uplift (to the end of the run) at its fullest, relative to u_upland (t18; t19 0.25)
RANGE = 0.35        # a minor range's uplift rate relative to a belt's
RANGE_GATE = -0.2   # the share of the range network that is raised: lower edge of the segment noise's smoothstep
HILLS_COARSE = 0.75  # hill country's 22 km noise weight ...
HILLS_FINE = 0.5     # ... and its 9 km noise weight
DOME = 2.5          # a dome's uplift rate relative to u_upland
FOLD = 0.6          # hardness contrast of a belt's folded bands
PLUTON = 0.8        # hardness of an intrusion


def peneplain(xyz):
    """The low old surface the history starts from (m): 250 m +- ~100 m at 40 km. Its top is a plateau's caprock."""
    return PENEPLAIN_M + 0.4 * PENEPLAIN_M * core.noise3(xyz, 40000.0, 3, 0.5, 31) / NOISE_STD


@dataclass
class Provinces:
    belt: np.ndarray        # orogenic belt, 0..1
    age: np.ndarray         # 0 young (active to the end) .. 1 old (stopped early)
    plateau: np.ndarray     # 0..1
    basin: np.ndarray       # 0..1
    hard: np.ndarray        # rock hardness, about -1 (soft) .. +1 (hard), without bedding
    strata: np.ndarray      # 0..1: how much of the rock is bedded (sedimentary)
    meso: np.ndarray        # meso-scale variation, ~N(0, 1)
    swell: np.ndarray       # broad uplift of the land between belts, 0 (shield, platform) .. ~1
    swell_end: np.ndarray   # fraction of the run at which the swell stopped rising, 0.3 .. 1
    plateau_start: np.ndarray  # fraction of the run at which a plateau starts to rise, 0.7 .. 0.9
    dome: np.ndarray        # late upland of the land between belts, 0..1
    dome_start: np.ndarray  # fraction of the run at which a dome starts to rise, 0.55 .. 0.9
    hills: np.ndarray = None      # hill country: the lasting uplift of the land between belts, 0..1
    ranges: np.ndarray = None     # minor range, 0..1
    range_age: np.ndarray = None  # 0 young (active to the end) .. 1 old (stopped at 40 % of the run)


def provinces(xyz, dx, seed=101):
    """The province fields at cell centres xyz (m) of a grid of spacing dx (m)."""
    warp = np.stack([_nz(xyz, 50000.0, 2, seed + k) for k in range(3)], axis=1) * 6000.0
    w = xyz + warp
    # belts: ridges of a warped noise (|N(0,1)| < 0.25 at their axis: a fifth of the planet, 0.4 at the fringe)
    nb = core.noise3(w, 110000.0, 3, 0.5, seed + 10)
    ridge = 1.0 - np.abs(nb) / (2.0 * NOISE_STD)
    belt = _smooth(0.8, 0.95, ridge)
    age = np.clip(0.5 + 0.35 * _nz(xyz, 140000.0, 2, seed + 11), 0.0, 1.0)
    # minor ranges: ridges of a second warped noise at 40 km (4-6 km wide), on about half of that network in
    # segments 20-60 km long, between the belts (about 6 % of the planet); each segment has its own age
    nr = core.noise3(w, 40000.0, 2, 0.5, seed + 26)
    ranges = (_smooth(0.82, 0.95, 1.0 - np.abs(nr) / (2.0 * NOISE_STD))
              * _smooth(RANGE_GATE, RANGE_GATE + 0.7, _nz(xyz, 70000.0, 2, seed + 27)) * (1.0 - belt))
    range_age = np.clip(0.5 + 0.4 * _nz(xyz, 60000.0, 1, seed + 28), 0.0, 1.0)
    # plateaus: blocks of about 8-20 km on about a thirtieth of the land (a 2-octave _nz has a std of ~1.17)
    plateau = _smooth(1.9, 2.4, _nz(w, 20000.0, 2, seed + 12)) * (1.0 - belt) * (1.0 - ranges)
    plateau_start = 0.7 + 0.2 * _smooth(-1.0, 1.0, _nz(xyz, 100000.0, 1, seed + 23))
    # basins: intermontane, 5-15 km across, on about a sixteenth of the land between belts
    basin = (_smooth(1.5, 2.1, -_nz(w, 14000.0, 2, seed + 13)) * (1.0 - belt) * (1.0 - plateau)
             * (1.0 - ranges))
    meso = _nz(xyz, 8000.0, _octaves(8000.0, dx), seed + 14)
    # rock domains (crystalline +, soft sediment -) at 25 km, harder in belt cores, softer in basins; meso on top
    dom = _nz(w, 25000.0, _octaves(25000.0, dx, 3), seed + 15)
    # folds: bands along the belt (level sets of its noise, a quarter of its std apart: ~4 km), bent by the meso field
    fold = np.cos(2.0 * np.pi * nb / (0.25 * NOISE_STD) + 0.6 * meso)
    # intrusions: hard bodies ~6 km across on about a twelfth of the ground
    pluton = _smooth(1.2, 1.6, _nz(w, 6000.0, _octaves(6000.0, dx, 2), seed + 18))
    hard = np.tanh(0.5 * dom + 0.7 * belt + 0.4 * ranges - 0.9 * basin + 0.25 * meso + FOLD * belt * fold
                   + PLUTON * pluton)
    strata = np.clip(_smooth(-0.2, 0.6, -dom) * (1.0 - 0.8 * belt) + plateau, 0.0, 1.0)
    # swells: a regional (120 km) and a subregional (35 km) field, so uplands and lowlands alternate inside a region;
    # none on about a sixth of the land, full on a sixth; ends spread over the run at both scales
    swell = _smooth(-0.9, 1.2, 0.75 * _nz(xyz, 120000.0, 2, seed + 16) + 0.55 * _nz(xyz, 35000.0, 2, seed + 19))
    swell_end = 0.3 + 0.7 * _smooth(-0.8, 0.8, 0.8 * _nz(xyz, 150000.0, 2, seed + 17)
                                    + 0.6 * _nz(xyz, 40000.0, 2, seed + 20))
    # domes: 10-30 km uplands on about a twelfth of the land between belts, rising from a time that varies
    dome = (_smooth(1.1, 1.7, _nz(w, 25000.0, 2, seed + 21)) * (1.0 - belt) * (1.0 - plateau) * (1.0 - basin)
            * (1.0 - ranges))
    dome_start = 0.55 + 0.35 * _smooth(-1.0, 1.0, _nz(xyz, 60000.0, 1, seed + 22))
    # hill country at 22 and 9 km (fixed octaves: every level sees the same uplift): none on about an eighth of the
    # land (small lowlands), full on an eighth
    hills = _smooth(-1.0, 1.0, HILLS_COARSE * _nz(w, 22000.0, 2, seed + 24) + HILLS_FINE * _nz(xyz, 9000.0, 2, seed + 25))
    return Provinces(belt=belt, age=age, plateau=plateau, basin=basin, hard=hard, strata=strata, meso=meso,
                     swell=swell, swell_end=swell_end, plateau_start=plateau_start, dome=dome, dome_start=dome_start,
                     hills=hills, ranges=ranges, range_age=range_age)


def uplift_rate(p: Provinces, t_frac: float, u_belt=1.6e-3, u_upland=6e-5, u_plateau=6e-4, u_basin=-1.5e-5):
    """Rock uplift rate (m/yr) at a fraction t_frac of the run. A belt of age a rises until 1 - 0.75 a of the run,
    a minor range of age a until 1 - 0.6 a; a plateau rises as a block late (from 70-90 % of it), so its canyons
    have not yet reached everywhere; the land between rises with its hill country to the end and with its swell
    until the swell ends, and a dome from its start to the end; a basin sinks slowly throughout."""
    z = np.zeros_like(p.belt)
    hills = z if p.hills is None else p.hills
    ranges = z if p.ranges is None else p.ranges
    range_age = z if p.range_age is None else p.range_age
    tf = np.full_like(p.belt, t_frac)
    stop = 1.0 - 0.75 * p.age
    belt_on = 1.0 - _smooth(stop - 0.08, stop + 0.08, tf)
    rstop = 1.0 - 0.6 * range_age
    range_on = 1.0 - _smooth(rstop - 0.08, rstop + 0.08, tf)
    plat_on = _smooth(p.plateau_start, p.plateau_start + 0.06, tf)
    # the plateau's uplift over the rest of the run is the same whenever it starts (about 1.7 km)
    plat_rate = u_plateau * 0.11 / np.maximum(1.0 - p.plateau_start - 0.03, 0.05)
    dome_on = _smooth(p.dome_start - 0.03, p.dome_start + 0.03, tf)
    # the land between: a tenth of u_upland always (a craton's isostatic rise as it is worn down, so its harder rock
    # is left standing), its hill country always, its swell on top until the swell ends
    swell_on = 1.0 - _smooth(p.swell_end - 0.05, p.swell_end + 0.05, tf)
    upland = (u_upland * (CRATON + HILLS * hills + SWELL * p.swell * swell_on) * np.maximum(1.0 + 0.4 * p.meso, 0.0)
              * (1.0 - p.basin) * (1.0 - p.plateau))   # a plateau is stable until it rises
    return (u_belt * (p.belt * belt_on + RANGE * ranges * range_on) * (1.0 + 0.25 * p.meso)
            + plat_rate * p.plateau * plat_on + upland + u_upland * DOME * p.dome * dome_on + u_basin * p.basin)


SEASON_C = 10.0      # half the range of the year's temperature about its mean (C)
SNOW_C = 1.0         # air temperature below which precipitation falls as snow (C)
MELT_M_PER_DEG_DAY = 0.005   # ice melted (m water) per positive degree-day
QUATERNARY = 0.87    # fraction of the history from which the climate cycles through ice ages
DT_PRE_C = 3.0       # mean temperature offset from today's before the ice ages ...
DT_QUAT_C = -5.0     # ... and through them (glacials ~ -7, interglacials ~ 0)
ICE_EROSION = 10.0   # extra down-cutting: a glacier's ice flux (m^3/yr) erodes as that many times the same water
                     # flux, where it is warm at its bed. Temperate glaciers erode some 10-100 times faster than
                     # rivers (Hallet et al. 1996): the glacial buzzsaw that keeps cold mountains from rising
                     # without end. With cold air dry (climate.cold_air) rivers alone let young belts in the cold
                     # reach 10-12.5 km (l0-t16); 3 left 6.4 km at the 99.9th percentile, 10 leaves 4.4 km. (It
                     # was 0 while cold ground had a rainforest's runoff, when 3 lowered a young polar belt 400 m.)
ICE_COLD_C = -18.0   # air temperature below which ice is frozen to its bed: it neither slides nor erodes ...
ICE_WARM_C = -6.0    # ... and above which it is at its melting point at the bed: it erodes fully
ICE_LATERAL = 8.0    # a glacier widens its trough: lateral erosion x (1 + ICE_LATERAL), no bank damping
ICE_REF = 1.0e6      # ice flux (m^3/yr) at which a node counts half as glaciated


def season(t_mean, amp=None, above=0.0):
    """For a year whose temperature runs as t_mean + amp cos(phase): (the fraction of it above `above` C, its mean
    excess over `above`, C). amp: SEASON_C as it is at the call (a level may set it from its parent's record)."""
    if amp is None:
        amp = SEASON_C
    x = np.clip((above - t_mean) / amp, -1.0, 1.0)
    frac = np.arccos(x) / np.pi
    excess = ((t_mean - above) * frac + amp * np.sqrt(1.0 - x * x) / np.pi)
    return frac, np.maximum(excess, 0.0)


class GlacierClimate:
    """Glaciers over a surface of its own. The ice mass balance (m/yr water, + accumulation, - ablation) at
    heights h: the game's temperature at h_ref by the lapse rate and the climate of the time (warmer before the
    ice ages, colder through them) and a seasonal cycle; snow is the climate's precipitation (with its orographic
    part) in the part of the year below SNOW_C, melt is positive degree-days. Wet heights grow vigorous glaciers,
    dry or very cold ground thin ice (cold air carries little snow: climate.cold_air). The ice flows down the drainage and is lost where it ablates (lem.evolve); where it
    flows it wears its walls back (ICE_LATERAL), widening its valley floor into a trough, and may cut down more
    (ICE_EROSION, ten times the same water). Only ice at its melting point at the bed slides and erodes (temperate
    glaciers); polar ice is frozen to its bed and keeps the ground under it. A level that starts at t0 of the history maps its own run onto the rest of it.
    Returns (balance m/yr, warm 0..1: how much the ice there erodes)."""

    erosion = ICE_EROSION
    lateral = ICE_LATERAL
    ref = ICE_REF
    bank_free = 0.5      # ice weight above which a trough's walls wear back whatever their height

    def __init__(self, temp_c, humidity, h_ref, t0=0.0):
        self.temp, self.hum, self.h_ref, self.t0 = temp_c, humidity, h_ref, t0

    def __call__(self, h, t_frac):
        g = self.t0 + t_frac * (1.0 - self.t0)
        dt = DT_QUAT_C if g >= QUATERNARY else DT_PRE_C
        t = self.temp + dt - climate.LAPSE_C_PER_M * (h - self.h_ref)
        add = np.clip(climate.OROGRAPHIC_M_PER_M * np.maximum(h, 0.0), 0.0, climate.OROGRAPHIC_MAX_M)
        precip = climate.water_balance(t, self.hum, precip_add_m=add, precip_scale=climate.cold_air(t))["P"]
        rain, _ = season(t, above=SNOW_C)
        _, pdd = season(t)
        bal = precip * (1.0 - rain) - MELT_M_PER_DEG_DAY * 365.0 * pdd
        return bal, _smooth(ICE_COLD_C, ICE_WARM_C, t)


class Bedding:
    """Hardness added by bedding at rock-frame elevation rock_z (m), weighted by how bedded the rock is: formations
    (thickness ~200 m) everywhere, and the beds inside them (~40 m) where the grid is fine enough to hold them
    (dx <= 100 m). Gently tilted, of varying thickness; in each a hard part (+0.8) and a soft part (-0.5), the
    edges smoothed over a twentieth of a bed."""

    def __init__(self, p: Provinces, xyz, dx, seed=101, formation_m=200.0, bed_m=40.0):
        self.strata = p.strata
        self.tilt = 400.0 * _nz(xyz, 30000.0, 2, seed + 20)
        vary = np.exp(0.4 * _nz(xyz, 40000.0, 2, seed + 21))
        self.scales = [(formation_m * vary, 1.0)]
        if dx <= 100.0:
            self.scales.append((bed_m * vary, 0.5))

    @staticmethod
    def _layer(ph):
        frac = ph - np.floor(ph)
        hard_w = np.where(frac < 0.35, _smooth(0.0, 0.05, frac) * (1.0 - _smooth(0.30, 0.35, frac)), 0.0)
        return -0.5 + 1.3 * hard_w

    def __call__(self, rock_z):
        z = rock_z + self.tilt
        out = np.zeros_like(z)
        for th, w in self.scales:
            out += w * self._layer(z / th)
        return self.strata * out / sum(w for _, w in self.scales)


@dataclass
class NodeParams:
    K: np.ndarray       # erodibility
    sc: np.ndarray      # threshold slope
    D: np.ndarray       # hillslope diffusivity (m^2/yr)
    G: np.ndarray       # deposition coefficient
    lat: np.ndarray     # lateral bank erosion, relative to the river's incision capacity
    a_crit: np.ndarray  # channel-head area (m^2): incision x a^2 / (a^2 + a_crit^2)
    lat_s_min: float = 0.0       # lateral erosion: least slope it acts with (core.lateral)
    lat_bank_m: float = np.inf   # lateral erosion: bank height at which it halves


A_CRIT0 = 5.0e4     # channel-head area on rock of hardness 0 (m^2); x e^(2.5 hard): dense channels on soft rock,
                    # sparse on hard rock, few on a caprock (its tableland stays whole between the canyons)
LAT_S_MIN = 0.1     # rivers swing into their banks as if at least this steep (core.lateral)
LAT_BANK_M = 30.0   # bank height (m) at which lateral erosion halves


def node_params(p: Provinces, hard, K0, sc0, D0, G0, lat0):
    """Process parameters from rock hardness (with bedding) and province: hard rock erodes slowly, stands steep,
    creeps little, confines its rivers and holds few channels (a resistant caprock keeps flat tops between its
    canyons); soft rock the opposite (dense drainage, badlands). Basins deposit more."""
    return NodeParams(K=K0 * np.exp(-0.8 * hard), sc=sc0 * np.exp(0.35 * hard), D=D0 * np.exp(-0.9 * hard),
                      G=G0 * (1.0 + 1.5 * p.basin) * np.exp(-0.4 * hard), lat=lat0 * np.exp(-1.2 * hard),
                      a_crit=A_CRIT0 * np.exp(2.5 * hard), lat_s_min=LAT_S_MIN, lat_bank_m=LAT_BANK_M)


class Rock:
    """Per-node process parameters of a grid: province hardness plus bedding at the rock's own elevation."""

    def __init__(self, p: Provinces, xyz, dx, K0, sc0, D0, G0, lat0, seed=101, cap_m=150.0):
        self.p = p
        self.bedding = Bedding(p, xyz, dx, seed)
        self.base = (K0, sc0, D0, G0, lat0)
        self.cap_base = peneplain(xyz) - cap_m

    def hardness(self, rock_z):
        """Hardness of the rock at rock-frame elevation rock_z: the province's, bedding, and a plateau's caprock
        (the top cap_m of the old surface, +1.6), which keeps a tableland flat while its rivers cut canyons."""
        cap = self.p.plateau * 1.6 * _smooth(self.cap_base - 10.0, self.cap_base + 10.0, rock_z)
        return self.p.hard + self.bedding(rock_z) + cap

    def __call__(self, rock_z):
        return node_params(self.p, self.hardness(rock_z), *self.base)
