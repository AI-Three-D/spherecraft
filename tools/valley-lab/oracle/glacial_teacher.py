"""Offline coastal control with shallow-ice flow, sliding and bedrock erosion."""
import argparse
import json
from pathlib import Path
import time

import numpy as np
from scipy.linalg import solve_banded
from scipy.ndimage import gaussian_filter, label, map_coordinates

from compare import render_asset
from floor_review import read_run
from run import Terrain


SECONDS_PER_YEAR = 365.25 * 24 * 3600
ICE_UNIT_WEIGHT = 917 * 9.81
GLEN_A = 2.4e-24 * SECONDS_PER_YEAR


def face_average(field, axis):
    field = np.swapaxes(field, axis, 0)
    return .5 * (field[1:] + field[:-1])


def implicit_sweep(surface, fixed, conductance, axis, factor):
    """Diffuse the ice surface along one axis with an open marine boundary."""
    s = np.moveaxis(surface, axis, -1)
    f = np.moveaxis(fixed, axis, -1)
    edges = np.moveaxis(conductance, 0, -1) * factor
    ab = np.zeros((3, *s.shape))
    ab[1] = 1
    ab[1, ..., :-1] += np.where(f[..., :-1], 0, edges)
    ab[1, ..., 1:] += np.where(f[..., 1:], 0, edges)
    ab[0, ..., 1:] = np.where(f[..., :-1], 0, -edges)
    ab[2, ..., :-1] = np.where(f[..., 1:], 0, -edges)
    result = solve_banded((1, 1), ab.reshape(3, -1), s.ravel(), check_finite=False)
    return np.moveaxis(result.reshape(s.shape), -1, axis)


def transport(ice, bed, ocean, conductance, axis, factor):
    """Limit each outgoing face by the donor column's available ice."""
    surface = implicit_sweep(bed + ice, ocean, conductance, axis, factor)
    s = np.swapaxes(surface, axis, 0)
    marine = np.swapaxes(ocean, axis, 0)
    depth = np.swapaxes(ice, axis, 0)
    flux = -np.diff(s, axis=0) * conductance * factor
    positive = np.where(marine[:-1], 0., np.maximum(flux, 0.))
    negative = np.where(marine[1:], 0., np.maximum(-flux, 0.))
    demand = np.zeros_like(depth)
    demand[:-1] += positive
    demand[1:] += negative
    outgoing = np.maximum(demand, 1e-20)
    weight = np.minimum(1., depth / outgoing)
    # Face directions descend the tentative surface, so incoming ice can
    # supply the donor without forming a cycle. The last weights use only
    # flux accepted on the previous iteration.
    for _ in range(3):
        supplied = depth.copy()
        supplied[1:] += positive * weight[:-1]
        supplied[:-1] += negative * weight[1:]
        weight = np.minimum(1., supplied / outgoing)
    forward = positive * weight[:-1]
    backward = negative * weight[1:]
    depth = depth.copy()
    depth[:-1] += backward - forward
    depth[1:] += forward - backward
    exported = depth[marine].sum()
    depth[marine] = 0
    return np.swapaxes(np.maximum(depth, 0.), 0, axis), exported, demand.sum(), (forward + backward).sum()


def mobility(bed, ice, humidity, dx):
    """Return face mobility and the magnitude and direction of sliding."""
    surface = bed + ice
    regularized = gaussian_filter(surface, 108. / dx)
    slope = np.gradient(regularized, dx)
    scalar_slope = np.hypot(*slope)
    stress = ICE_UNIT_WEIGHT * ice * scalar_slope
    # Temperate ice forms more readily under thick, wet glaciers. The
    # bounded sliding law represents drag by the valley walls at high stress.
    temperate = np.clip((ice - 30) / 190, 0, 1) * (.5 + .5 * humidity)
    stress_ratio = (stress / 1.15e5)**3
    sliding = 115 * stress_ratio / (1 + stress_ratio) * temperate
    faces = []
    for axis in range(2):
        s = np.swapaxes(surface, axis, 0)
        gradient = np.diff(s, axis=0) / dx
        thick = np.swapaxes(ice, axis, 0)
        # A dry surface uphill of an ice edge has no capacity to transport
        # downhill ice. Upwinding also allows ice to advance onto dry land.
        support = np.where(gradient > 0., thick[1:], thick[:-1])
        slope_face = face_average(scalar_slope, axis)
        deform = .4 * GLEN_A * ICE_UNIT_WEIGHT**3 * support**5 * slope_face**2
        basal = face_average(sliding / np.maximum(scalar_slope, .001), axis) * support
        faces.append((deform + basal) * (support > .01))
    return faces, sliding, slope, scalar_slope


def retreat(terrain, resolution, dt, years, strength, antecedent=None, grounding=False):
    dx = terrain.dx
    jump = round(resolution / dx)
    rows = slice(None, None, jump)
    dense = terrain.base if antecedent is None else antecedent
    bed = gaussian_filter(dense, 42. / dx)[rows, rows].copy()
    ocean = terrain.ocean[rows, rows]
    lake = terrain.lake[rows, rows]
    protected = ocean | lake
    sea = terrain.sea
    bed[ocean] = sea
    ice = np.zeros_like(bed)
    humidity = gaussian_filter(terrain.samples[..., 5], 128. / dx)[rows, rows].astype(float)
    temp = gaussian_filter(terrain.samples[..., 6], 128. / dx)[rows, rows].astype(float) * 70 - 30
    # Remove the local lapse-rate contribution before using game temperature
    # as a regional climate anomaly on the paleoclimate forcing.
    climate = gaussian_filter(temp + .006 * (bed - sea), 3000 / resolution)
    climate -= np.median(climate[~ocean])
    ela_shift = climate / .006
    erodibility = terrain.erodibility[rows, rows]
    strength = strength * np.clip(erodibility, .62, 1.3)
    source_bed = bed.copy()
    dx2 = resolution**2
    max_ice = 0.
    peak = 0.
    snowfall = 0.
    ablation = 0.
    calving = 0.
    requested_transport = 0.
    moved_ice = 0.
    intervals = int(np.ceil(years / dt))
    dt = years / intervals
    marine_depth = np.zeros_like(bed)
    for step in range(intervals):
        phase = (step + .5) / intervals
        # A glacial advance, a cold interval, then a faster retreat.
        snowline = sea + np.interp(phase, [0., .24, .66, 1.], [1550., 230., 230., 1940.])
        balance = bed + ice - snowline - ela_shift
        accumulation = np.minimum(1.35, np.maximum(balance * .0048, 0.) * (.35 + humidity))
        melt = np.maximum(-balance * .0062, 0.)
        supply = dt * accumulation
        supply[ocean] = 0
        snowfall += supply.sum()
        loss = np.minimum(ice + supply, dt * melt)
        ablation += loss.sum()
        ice += supply - loss
        faces, sliding, slope, total_slope = mobility(bed, ice, humidity, resolution)
        for axis in (step % 2, 1 - step % 2):
            ice, exported, demanded, moved = transport(ice, bed, ocean, faces[axis], axis, dt / dx2)
            calving += exported
            requested_transport += demanded
            moved_ice += moved
        ice_gradient = np.gradient(gaussian_filter(bed, 83. / resolution), resolution)
        lee = np.divide(sum(d * g for d, g in zip(slope, ice_gradient)),
                        np.maximum(total_slope, .001))
        quarry = .00031 * sliding * (.45 + .55 * np.tanh(lee / .24))
        abrasion = 3.6e-6 * sliding**1.84
        rate = np.maximum(abrasion + quarry, 0) * strength
        if grounding:
            if step % max(1, round(10 / dt)) == 0:
                patches, _ = label(bed <= sea)
                connected = np.unique(patches[ocean])
                wet_bed = np.isin(patches, connected[connected != 0])
                marine_depth = np.where(wet_bed, np.maximum(sea - bed, 0.), 0.)
            # The fjord water takes part of the ice load off the bed. A
            # floating tongue cannot abrade or quarry its substrate.
            pressure = np.maximum(ice - (1027. / 917.) * marine_depth, 0.)
            rate *= np.minimum(pressure / np.maximum(ice, 1.), 1.)
        rock_loss = gaussian_filter(rate * dt * np.clip((ice - 4) / 20, 0, 1), 79. / resolution)
        rock_loss[protected] = 0
        # Shallow shelves lose ice across the coast. Allow new marine water
        # only after the run, through a connected part of the real shoreline.
        bed -= rock_loss
        peak = max(peak, float(sliding.max()))
        max_ice = max(max_ice, float(ice.max()))
    dz = gaussian_filter(bed - source_bed, 90. / resolution)
    coordinates = np.indices(dense.shape, dtype=float) / jump
    change = np.minimum(map_coordinates(dz, coordinates, order=3, mode="nearest"), 0)
    eroded = dense + change
    eroded[terrain.water] = dense[terrain.water]
    below = eroded < sea
    components, _ = label(below)
    connected = np.unique(components[terrain.ocean])
    wet = (np.isin(components, connected[connected != 0]) & below) | terrain.water
    eroded[~wet] = np.maximum(eroded[~wet], terrain.floor[~wet] + .01)
    # Lake-cell containment survives an ice advance over an authored lake.
    eroded[~terrain.water & (terrain.floor > sea)] = np.maximum(
        eroded[~terrain.water & (terrain.floor > sea)], terrain.floor[~terrain.water & (terrain.floor > sea)] + .01)
    wet &= (eroded < sea) | terrain.water
    metrics = {"processGridM": resolution, "iceStepYears": dt, "years": years,
               "marineGroundingPressure": grounding,
               "maxIceThicknessM": max_ice, "peakSlidingMPerYear": peak,
               "limitedFaceFluxPct": 100 * (1 - moved_ice / max(requested_transport, 1.)),
               "iceBudgetResidualPctSnowfall": 100 * (snowfall - ablation - calving - ice.sum()) / max(snowfall, 1.),
               "marineDischargePctSnowfall": 100 * calving / max(snowfall, 1.),
               "remainingIceKm3": float(ice.sum() * dx2 / 1e9),
               "newSeaKm2": float(np.count_nonzero(wet & ~terrain.water) * dx**2 / 1e6),
               "maxCutM": float(np.max(dense - eroded)),
               "cutKm3": float(np.maximum(dense - eroded, 0).sum() * dx**2 / 1e9)}
    return eroded, wet, metrics


def talus(terrain, height, source, wet, iterations):
    """Move rock downhill along oversteepened walls exposed by the ice."""
    h = height.astype(float).copy()
    movable = (~wet & terrain.active & (terrain.floor <= terrain.sea)).astype(float)
    rock = np.clip((1.22 - terrain.erodibility) / .70, 0, 1)
    angle = .66 + .35 * rock
    fresh_cut = np.maximum(gaussian_filter(source - h, 49 / terrain.dx), 0.)
    abandoned_ice = np.clip(fresh_cut / 20, 0, 1) * movable
    debris = (.07 + .11 * (1 - rock)) * fresh_cut * abandoned_ice
    rock_inventory = debris.sum() * terrain.dx**2
    sections = []
    for dy, east in ((1, 0), (0, 1), (1, 1), (1, -1)):
        a = (slice(None, -dy) if dy else slice(None),
             slice(None, -1) if east > 0 else slice(1, None) if east < 0 else slice(None))
        b = (slice(dy, None), slice(1, None) if east > 0 else slice(None, -1) if east < 0 else slice(None))
        sections.append((a, b, terrain.dx * np.hypot(dy, east), .5 * (angle[a] + angle[b]),
                         movable[a] * movable[b]))
    for _ in range(iterations):
        outgoing = np.zeros_like(h)
        transfers = []
        for a, b, distance, critical, solid in sections:
            slope = (h[a] - h[b]) / distance
            fall = .074 * terrain.dx * np.maximum(abs(slope) - critical, 0.) * solid
            forward = np.where(slope > 0., fall, 0.)
            backward = np.where(slope < 0., fall, 0.)
            outgoing[a] += forward
            outgoing[b] += backward
            transfers.append((forward, backward))
        fraction = np.minimum(1., debris / np.maximum(outgoing, 1e-10))
        moved = np.zeros_like(h)
        for (a, b, *_), (forward, backward) in zip(sections, transfers):
            transfer = forward * fraction[a] - backward * fraction[b]
            moved[a] -= transfer
            moved[b] += transfer
        h += moved
        debris += moved
        np.maximum(debris, 0., out=debris)
    delta = h - height
    return h, {"iterations": iterations, "suppliedDebrisM3": float(rock_inventory),
               "cutM3": float(-np.minimum(delta, 0).sum() * terrain.dx**2),
               "depositedM3": float(np.maximum(delta, 0).sum() * terrain.dx**2),
               "massResidualM3": float(delta.sum() * terrain.dx**2),
               "maximumApronM": float(delta.max()), "maximumRetreatM": float(-delta.min())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--years", type=float, default=14000)
    parser.add_argument("--step", type=float, default=8)
    parser.add_argument("--grid", type=int, choices=[64, 128], default=128)
    parser.add_argument("--erosion", type=float, default=1.)
    parser.add_argument("--antecedent", type=Path, help="Use a completed fluvial solve as the preglacial terrain.")
    parser.add_argument("--marine-pressure", action="store_true",
                        help="Reduce sliding erosion under ice buoyed by connected seawater.")
    parser.add_argument("--retreat-source", type=Path, help="Reuse the bed from a completed ice retreat.")
    parser.add_argument("--talus-steps", type=int, default=0,
                        help="Run conservative slope failure on freshly exposed valley walls.")
    args = parser.parse_args()
    if args.step <= 0 or args.years <= 0 or args.erosion < 0 or args.talus_steps < 0:
        parser.error("The timestep and duration must be positive, erosion nonnegative.")
    terrain = Terrain(args.sample)
    if args.grid % terrain.dx != 0:
        parser.error("The ice process grid must be a multiple of the terrain sample pitch.")
    args.output.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    antecedent = None
    if args.antecedent:
        antecedent, _ = read_run(args.antecedent)
        if antecedent.shape != terrain.base.shape:
            parser.error("The antecedent terrain must match the sample domain.")
        terrain.constrain(antecedent)
    if args.retreat_source:
        with np.load(args.retreat_source / "retreat.npz") as field:
            height, wet = field["height"], field["wet"]
        if height.shape != terrain.base.shape or wet.shape != height.shape:
            parser.error("The retreated bed must match the sample lattice.")
        checks = json.loads((args.retreat_source / "metrics.json").read_text())["checks"]
    else:
        height, wet, checks = retreat(terrain, args.grid, args.step, args.years, args.erosion, antecedent, args.marine_pressure)
    climate = [terrain.samples[:, :, i] for i in (6, 5, 7)]
    series = {
        "proto": terrain.base,
        "glacial": height,
    }
    if antecedent is not None:
        series["antecedent"] = antecedent
    if args.talus_steps:
        source = terrain.base if antecedent is None else antecedent
        height, checks["talus"] = talus(terrain, height, source, wet, args.talus_steps)
        series["talus"] = height
    metadata = {k: terrain.meta[k] for k in ("biome", "radius")}
    metadata.update(site=terrain.meta["name"], siteId=terrain.meta["id"],
                    checks=checks, series={}, seconds=time.monotonic()-start)
    for key, z in series.items():
        water = wet if key in ("glacial", "talus") else terrain.water
        render = render_asset(args.output, key, z, terrain.level, water, *climate, terrain.dx)
        metadata["series"][key] = {"render": render}
    (args.output / "metrics.json").write_text(json.dumps(metadata, indent=2) + "\n")
    np.savez(args.output / "retreat.npz", height=height.astype("<f4"), wet=wet)
    print(json.dumps(metadata["checks"]))


if __name__ == "__main__":
    main()
