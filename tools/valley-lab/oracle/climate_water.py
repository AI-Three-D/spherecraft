"""The planet prototype's climate water balance, in SI units per year.

Humidity and temperature come from the game; the precipitation, evaporation,
and Budyko mapping matches tools/planet-solve/planetSolve.js defaults. Net
lake evaporation can be negative when precipitation exceeds evaporation.
"""
from dataclasses import dataclass
import numpy as np


@dataclass(frozen=True)
class ClimateWaterConfig:
    precipitation_min_mm: float = 50.
    precipitation_max_mm: float = 2600.
    humidity_low: float = .10
    humidity_high: float = .90
    precipitation_exponent: float = 2.
    pet_per_degree_mm: float = 55.
    pet_zero_c: float = -5.
    budyko_w: float = 2.6
    lake_evaporation_factor: float = 1.1


def climate_water(temperature_c, humidity, config=ClimateWaterConfig()):
    temperature, humid = np.broadcast_arrays(np.asarray(temperature_c, dtype=float), np.asarray(humidity, dtype=float))
    numbers = np.asarray(list(vars(config).values()), dtype=float)
    if not np.isfinite(temperature).all() or not np.isfinite(humid).all() or not np.isfinite(numbers).all():
        raise ValueError('climate inputs and parameters must be finite')
    if (config.precipitation_min_mm <= 0 or config.precipitation_max_mm < config.precipitation_min_mm or
        config.humidity_high <= config.humidity_low or config.precipitation_exponent <= 0 or
        config.pet_per_degree_mm < 0 or config.budyko_w <= 1 or config.lake_evaporation_factor < 0):
        raise ValueError('invalid climate water parameters')
    x = np.clip((humid-config.humidity_low)/(config.humidity_high-config.humidity_low), 0., 1.)
    precipitation = config.precipitation_min_mm + (config.precipitation_max_mm-config.precipitation_min_mm)*x**config.precipitation_exponent
    pet = np.maximum(0., config.pet_per_degree_mm*(temperature-config.pet_zero_c))
    phi = pet/precipitation
    actual = precipitation*(1.+phi-(1.+phi**config.budyko_w)**(1./config.budyko_w))
    runoff = np.maximum(0., precipitation-actual)
    net_lake_evaporation = config.lake_evaporation_factor*pet-precipitation
    return {'precipitation': precipitation*.001, 'potential_evaporation': pet*.001,
            'runoff': runoff*.001, 'lake_net_evaporation': net_lake_evaporation*.001}
