"""Climate -> water balance, using the same rules as tools/planet-solve/planetSolve.js (climateWater).

Precipitation rises with game humidity, potential evaporation with temperature, runoff follows Fu's form of the
Budyko curve. Open water evaporates lakeEvapFactor x PET. All outputs in metres per year.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class ClimateParams:
    precip_min_mm: float = 50.0
    precip_max_mm: float = 2600.0
    precip_low_humidity: float = 0.10
    precip_high_humidity: float = 0.90
    precip_exponent: float = 2.0
    pet_per_deg_mm: float = 55.0
    pet_zero_c: float = -5.0
    budyko_w: float = 2.6
    lake_evap_factor: float = 1.1


# Cold air holds little water. The game's humidity sets the precipitation of warm air; below COLD_AIR_C it falls by
# COLD_AIR_PER_C a degree, about what Earth's precipitation does from the temperate zones to the poles (0.9 m/yr at
# 10 C, 0.25 at -15, 0.05 at -50): a cold region is a desert, however humid. Without it, cold ground got a
# rainforest's precipitation with no evaporation, the most erosive runoff on the planet (2.2-2.5 m/yr beyond 40
# degrees against 0.6 in the tropics), and was worn to flat lowlands. The erosion and glacier climates use it;
# today's water keeps the game's rules (precip_scale 1).
COLD_AIR_C = 10.0
COLD_AIR_PER_C = 0.045


def cold_air(temp_c):
    """Precipitation of air at temp_c against warm air's (0..1)."""
    return np.exp(COLD_AIR_PER_C * np.minimum(np.asarray(temp_c, np.float64) - COLD_AIR_C, 0.0))


def water_balance(temp_c, humidity, p: ClimateParams = ClimateParams(), precip_add_m=0.0, precip_scale=1.0):
    """Returns dict of P, PET, runoff R and lake net evaporation (m/yr). precip_add_m: precipitation added (m/yr),
    e.g. orographic; precip_scale: the whole precipitation scaled (cold_air)."""
    x = np.clip((humidity - p.precip_low_humidity) / (p.precip_high_humidity - p.precip_low_humidity), 0, 1)
    P = (p.precip_min_mm + (p.precip_max_mm - p.precip_min_mm) * x ** p.precip_exponent
         + 1000.0 * precip_add_m) * precip_scale
    PET = np.maximum(0.0, p.pet_per_deg_mm * (temp_c - p.pet_zero_c))
    phi = PET / P
    aet = P * (1 + phi - (1 + phi ** p.budyko_w) ** (1 / p.budyko_w))
    R = np.maximum(0.0, P - aet)
    lake_net = p.lake_evap_factor * PET - P
    return {"P": P / 1000.0, "PET": PET / 1000.0, "R": R / 1000.0, "lake_net": lake_net / 1000.0}


def erosion_runoff(temp_c, humidity, pluvial_humidity=0.15, pluvial_cooling=3.0, floor=0.02,
                   p: ClimateParams = ClimateParams(), precip_add_m=0.0):
    """Runoff that drives long-term erosion: a wetter, cooler past climate (wadis in today's deserts keep their
    valleys) with a small floor so no land is entirely fluvially inert; cold air carries less of it (cold_air).
    m/yr."""
    t = temp_c - pluvial_cooling
    wb = water_balance(t, np.clip(humidity + pluvial_humidity, 0, 1), p, precip_add_m, cold_air(t))
    return np.maximum(wb["R"], floor), wb


LAPSE_C_PER_M = 0.0065
OROGRAPHIC_M_PER_M = 0.35e-3     # precipitation added per metre of elevation (m/yr per m)
OROGRAPHIC_MAX_M = 1.0


def relief_climate(temp_c, humidity, h_ref):
    """The erosion climate over a surface of its own: the game's temperature and humidity are for the game's ground
    h_ref; over ground h the air is colder by the lapse rate, and rising air wets the heights (orographic
    precipitation, OROGRAPHIC_M_PER_M per metre above sea level up to OROGRAPHIC_MAX_M). Returns runoff_fn(h) ->
    (erosion runoff, lake net evaporation), m/yr."""
    def runoff_fn(h):
        t = temp_c - LAPSE_C_PER_M * (h - h_ref)
        add = np.clip(OROGRAPHIC_M_PER_M * np.maximum(h, 0.0), 0.0, OROGRAPHIC_MAX_M)
        r, wb = erosion_runoff(t, humidity, precip_add_m=add)
        return r, wb["lake_net"]
    return runoff_fn
