"""Construct a graded reference floor along one continuously routed trunk."""
import argparse
import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from scipy.ndimage import binary_dilation, gaussian_filter, gaussian_filter1d, label, map_coordinates
from scipy.spatial import cKDTree

from compare import lake_spill_check, metric_window, render_asset
from floor import along_channel, drainage, outlet_protection
from floor_review import read_run
from forcing import Forcing
from run import Fastscape, Nest, Terrain


def smoothstep(value):
    x = np.clip(value, 0, 1)
    return x * x * (3 - 2 * x)


def smootherstep(value):
    x = np.clip(value, 0, 1)
    return x**3 * (10 + x * (-15 + 6 * x))


def choose_trunk(terrain, base, protected, runoff, minimum_discharge, max_grade):
    flat = base.ravel()
    dx, n = terrain.dx, base.shape[0]
    routing_height = gaussian_filter(base, 24 / dx)
    filled, discharge, receiver, order = drainage(terrain, routing_height, runoff)
    grade, _ = along_channel(filled, receiver, dx)
    crop = np.zeros(base.shape, dtype=bool)
    crop[metric_window(n, dx, min(6400, (n - 1) * dx - 1200))] = True
    valid = ((discharge >= minimum_discharge) & (grade < max_grade * (.062 / .048)) & (grade > .00003) & crop.ravel()
             & (filled - routing_height.ravel() < 2.5) & ~protected.ravel())
    length = np.zeros(discharge.size)
    for node in order:
        next_node = receiver[node]
        if valid[node] and valid[next_node] and next_node != node:
            unit = np.hypot(next_node // n - node // n, next_node % n - node % n)
            length[node] = length[next_node] + dx * unit
    origin = np.argmax(length * (discharge / minimum_discharge)**.22)
    route = [origin]
    while receiver[route[-1]] != route[-1] and valid[receiver[route[-1]]]:
        route.append(receiver[route[-1]])
    if length[origin] < 960:
        raise ValueError(f"No supported trunk at least 960 m long (longest selected reach {length[origin]:.0f} m).")
    indexes = np.asarray(route)
    xy = np.column_stack(np.divmod(indexes, n)).astype(float) * dx
    start_height = flat[indexes]
    return xy, discharge[indexes], start_height


def graded_profile(samples, original, allowance, max_grade):
    """Fit a downstream-graded stage with a gradual start and end transition."""
    length = samples[-1]
    bed = gaussian_filter1d(original, 75 / np.median(np.diff(samples)), mode="nearest")
    taper = smoothstep(np.minimum(samples, length - samples) / min(420, .22 * length))
    target = bed + allowance * taper
    # The valley's downstream end supplies base level and the local valley
    # profile supplies a target. Bound both signs of the grade over each segment.
    stage = target.copy()
    for index in range(stage.size - 2, -1, -1):
        run = samples[index + 1] - samples[index]
        stage[index] = np.clip(stage[index], stage[index + 1] + .00015 * run,
                               stage[index + 1] + max_grade * run)
    return stage, taper


def make_profile(terrain, source, protected, runoff, minimum_discharge, rise, floor_width, max_grade):
    dx = terrain.dx
    clearance = binary_dilation(protected, iterations=max(1, round(80 / dx)))
    vertices, discharge, old_bed = choose_trunk(terrain, source, clearance, runoff, minimum_discharge, max_grade)
    distances = np.r_[0, np.cumsum(np.linalg.norm(np.diff(vertices, axis=0), axis=1))]
    positions = np.linspace(0, distances[-1], int(np.ceil(distances[-1] / 6)) + 1)
    path = np.stack([np.interp(positions, distances, axis) for axis in vertices.T], axis=1)
    for axis in range(2):
        path[:, axis] = gaussian_filter1d(path[:, axis], 27 / (positions[1] - positions[0]), mode="nearest")
    discharge = np.interp(positions, distances, discharge)
    rock = map_coordinates(terrain.erodibility, path.T / dx, order=1)
    strength = map_coordinates(terrain.relief, path.T / dx, order=1)
    rugged = strength / (strength + 65)
    bed = np.interp(positions, distances, old_bed)
    soft = np.clip(rock / 1.05, .65, 1.20)
    half_floor = floor_width * np.clip((discharge / 3e6)**.25, .64, 1.6) * soft
    dy, east = np.gradient(path, axis=0).T
    normal = np.stack((east, -dy), axis=1) / np.maximum(np.hypot(dy, east)[:, None], 1e-6)
    shoulders = []
    for side in (-1, 1):
        side_position = path + side * (half_floor + 105)[:, None] * normal
        shoulders.append(map_coordinates(source, side_position.T / dx, order=1, mode="nearest"))
    allowance = np.clip(gaussian_filter1d(np.minimum(*shoulders) - bed - 2.5, 14), 0, rise)
    bank_offset = np.clip(gaussian_filter1d((shoulders[0] - shoulders[1]) / 180, 12), -.27, .27)
    distance = np.r_[0, np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    stage, taper = graded_profile(distance, bed, allowance, max_grade)
    return {
        "path": path, "distance": distance, "stage": stage, "normal": normal,
        "half_floor": half_floor, "bank_offset": bank_offset,
        "apron_width": (110 + 145 * (1 - rugged)) * soft,
        "apron_grade": np.clip((.10 + .65 * rugged**2) / soft, .10, .78),
        "half_water": np.clip(22 * (discharge / 3e6)**.32, 15, 43),
        "depth": np.clip(1.7 + (discharge / 6e6)**.32, 2, 3.8),
        "taper": taper,
    }


def construct(terrain, source, runoff, minimum_discharge=1.5e6, rise=24., floor_width=165.,
              max_grade=.048, profile=None, single_transition=False):
    n, dx = source.shape[0], terrain.dx
    _, _, initial_receiver, initial_order = drainage(terrain, source)
    protected = outlet_protection(terrain, initial_receiver, initial_order)
    if profile is None:
        profile = make_profile(terrain, source, protected, runoff, minimum_discharge, rise, floor_width, max_grade)
    if single_transition:
        profile = {**profile, "single_transition": np.asarray(True)}
    path, distance, stage, half_floor, half_water, channel_depth, taper = (
        profile[key] for key in ("path", "distance", "stage", "half_floor", "half_water", "depth", "taper")
    )
    points = np.moveaxis(np.indices(source.shape, dtype=float), 0, -1) * dx
    apart, nearest = cKDTree(path).query(points)
    side = np.einsum("ijk,ijk->ij", points - path[nearest], profile["normal"][nearest])
    strength = smoothstep(taper[nearest])
    apron = profile["apron_width"][nearest]
    floor = half_floor[nearest] * (1 + np.sign(side) * profile["bank_offset"][nearest])
    water = half_water[nearest]
    surface = stage[nearest]
    channel_distance = apart
    if "river_path" in profile:
        channel_distance, channel_nearest = cKDTree(profile["river_path"]).query(points)
        water = half_water[channel_nearest]
        surface = stage[channel_nearest]
    else:
        channel_nearest = nearest
    cross = .82 + .007 * np.maximum(0, channel_distance - water)
    cross -= (channel_depth[channel_nearest] + .82) * (1 - smoothstep(channel_distance / water))
    floor_height = surface + cross
    across_apron = np.clip((apart - floor) / apron, 0, 1)
    talus = floor_height + profile["apron_grade"][nearest] * apron * across_apron**profile.get("apron_power", 1.)
    if profile.get("wall_detail"):
        inherited = source - gaussian_filter(source, 55 / dx)
        talus += profile["wall_detail"] * smoothstep(3 * across_apron) * inherited
    # Let the apron meet the natural walls from below. Without this bound a
    # low bank receives a synthetic crest outside the actual floodplain.
    target = np.maximum(floor_height, np.minimum(talus, source))
    influence = strength * (1 - smoothstep((apart - floor) / apron))
    if "wall_rise" in profile:
        bank = (side > 0).astype(np.intp)
        wall_width = profile["wall_width"][nearest, bank]
        wall_height = profile["wall_rise"][nearest, bank]
        wall_rock = profile["wall_rock"][nearest, bank]
        fraction = np.clip((apart - floor) / wall_width, 0., 1.)
        natural_detail = source - gaussian_filter(source, 58 / dx)
        wall = floor_height + wall_height * fraction ** (1.35 + .75 * wall_rock)
        wall += wall_rock * smoothstep(4 * fraction) * natural_detail
        cut = np.maximum(source - wall, 0)
        cut *= smoothstep(cut / 4)
        fill = np.maximum(floor_height - source, 0) * (1 - smoothstep(2.8 * fraction))
        target = source - cut + fill
        target = np.where(apart < floor, floor_height, target)
        influence = strength * (1 - smoothstep(fraction))
    elif profile.get("single_transition"):
        target = floor_height
        influence = strength * (1 - smootherstep((apart - floor) / apron))
    influence[protected] = 0
    terrain_height = source + influence * (target - source)
    if "wall_rise" in profile:
        # Ease the narrow transition between the fitted floor and inherited
        # rock. Keep the true river bed and retain roughness higher up.
        foot = strength * (1 - smootherstep((apart - floor) / 125))
        foot *= smootherstep((channel_distance - water) / 35)
        foot[protected] = 0
        terrain_height += foot * (gaussian_filter(terrain_height, 27 / dx) - terrain_height)
    terrain.constrain(terrain_height)
    shown = ((channel_distance < water) & (strength > .94) & ~protected
             & (terrain_height < surface - .06))
    wet = terrain.water | shown
    level = np.where(shown, surface, terrain.level)
    if np.any(terrain_height[shown] >= level[shown]) or not np.array_equal(terrain_height[protected], source[protected]):
        raise RuntimeError("Floor construction modified protected terrain or placed water below its bed.")
    components, _ = label(shown, structure=np.ones((3, 3), dtype=int))
    sizes = np.bincount(components.ravel())[1:]
    delta = terrain_height - source
    dry_floor = (apart < floor) & (strength > .94) & ~wet

    def gentle_ground(height):
        dy, east = np.gradient(gaussian_filter(height, 16 / dx), dx)
        gentle = np.hypot(dy, east) < np.tan(np.radians(5))
        return float((gentle & dry_floor).sum() * dx**2 / 1e6)

    section = {
        "trunkLengthM": float(distance[-1]),
        "longitudinalGradeRange": [float(x) for x in np.percentile(-np.diff(stage) / np.diff(distance), [0, 100])],
        "floorWidthMRange": [float(2 * np.min(half_floor)), float(2 * np.max(half_floor))],
        "waterWidthMRange": [float(2 * np.min(half_water)), float(2 * np.max(half_water))],
        "footprintKm2": float(np.count_nonzero(influence) * dx**2 / 1e6),
        "newWaterKm2": float(shown.sum() * dx**2 / 1e6),
        "connectedWaterShare": float(sizes.max(initial=0) / max(1, shown.sum())),
        "gentleDryFloorKm2": [gentle_ground(source), gentle_ground(terrain_height)],
        "positiveChangeM3": float(np.maximum(delta, 0).sum() * dx**2),
        "negativeChangeM3": float(np.maximum(-delta, 0).sum() * dx**2),
    }
    if terrain.lake.any():
        section["lakeSpillBefore"] = lake_spill_check(terrain, source)
        section["lakeSpillAfter"] = lake_spill_check(terrain, terrain_height)
    midpoint = len(path) // 2
    dy, east = path[midpoint + 8] - path[midpoint - 8]
    focus = path[midpoint] - (n - 1) * dx / 2
    reach = min(1300, 3750 - abs(focus).max())
    pose = [float(np.arctan2(east, dy)), float(reach), float(focus[1]), float(focus[0])]
    return terrain_height, level, wet, section, pose, profile


def supply(terrain, parent_path, run, solve):
    if parent_path is None:
        return terrain.rain
    parent = Fastscape(Terrain(parent_path), solve["k"], solve["diffusivity"], solve["slopeExponent"])
    with np.load(run) as fields:
        parent.height[:] = fields["outer"]
    parent.route()
    _, inflow = Nest(parent, SimpleNamespace(terrain=terrain)).forcing()
    return terrain.rain + inflow


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("samples", type=Path)
    parser.add_argument("erosion", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--parent", type=Path)
    parser.add_argument("--profile", type=Path, help="Evaluate the exact physical reach from an earlier metrics.json.")
    parser.add_argument("--single-transition", action="store_true", help="Blend the floor directly into the shoulder.")
    parser.add_argument("--source-discharge", type=float, default=1.5e6, help="Minimum discharge in m³/year.")
    parser.add_argument("--rise", type=float, default=24.)
    parser.add_argument("--floor-half-width", type=float, default=165.)
    parser.add_argument("--max-grade", type=float, default=.048,
                        help="Maximum downhill water grade as rise/run. Increase for confined steep streams.")
    args = parser.parse_args()
    controls = np.array([args.source_discharge, args.rise, args.floor_half_width, args.max_grade])
    if not np.isfinite(controls).all() or (controls <= 0).any():
        parser.error("Discharge, rise, width and grade must be finite positive values.")
    t = Terrain(args.samples, forcing=Forcing(regional_transport=True))
    before, solve = read_run(args.erosion)
    domain = {"metres": (before.shape[0] - 1) * t.dx, **{key: t.meta[key] for key in ("id", "lat", "lon", "radius")}}
    profile = None
    if args.profile:
        saved = json.loads(args.profile.read_text())
        if saved["domain"] != domain:
            raise ValueError("The profile belongs to a different world domain.")
        profile = {key: np.asarray(value, dtype=float) for key, value in saved["profile"].items()}
    runoff = supply(t, args.parent, args.erosion, solve) if profile is None else None
    after, level, wet, measures, pose, profile = construct(t, before, runoff, args.source_discharge,
                                                           args.rise, args.floor_half_width, args.max_grade, profile,
                                                           single_transition=args.single_transition)
    folder = args.output
    folder.mkdir(exist_ok=True, parents=True)
    climate = (t.samples[:, :, 6], t.samples[:, :, 5], t.samples[:, :, 7])
    series = {}
    for key, height, stage, mask in (("proto", before, t.level, t.water), ("floor", after, t.level, t.water),
                                     ("water", after, level, wet)):
        series[key] = {"render": render_asset(folder, key, height, stage, mask, *climate, t.dx)}
    record = {
        "site": t.meta["name"], "siteId": t.meta["id"], "biome": t.meta["biome"], "radius": t.meta["radius"],
        "domain": domain, "profile": {key: value.tolist() for key, value in profile.items()},
        "groundPose": pose, "solve": solve, "series": series, "measures": measures,
    }
    (folder / "metrics.json").write_text(json.dumps(record, indent=2) + "\n")


if __name__ == "__main__":
    main()
