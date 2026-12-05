"""Fit and render a bounded alpine trough on a routed stream."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import binary_dilation, gaussian_filter, gaussian_filter1d, map_coordinates

from compare import metric_window, render_asset
from floor import along_channel, drainage, outlet_protection
from floor_review import read_run
from forcing import Forcing
from run import Terrain
from trunk_floor import construct, smoothstep, supply


def choose_reach(terrain, height, runoff, protected, max_cut, max_fill, maximum_grade):
    pitch, n = terrain.dx, height.shape[0]
    smooth = gaussian_filter(height, 40 / pitch)
    filled, discharge, next_node, _ = drainage(terrain, smooth, runoff)
    _, further = along_channel(filled, next_node, pitch)
    ids = np.arange(height.size)
    y, x = np.divmod(ids, n)
    fy, fx = np.divmod(further, n)
    tangent = np.maximum(np.hypot(fy - y, fx - x), 1.0)
    dy, dx = (x - fx) / tangent, (fy - y) / tangent
    radius = 275 / pitch
    left = map_coordinates(smooth, [y + radius * dy, x + radius * dx], order=1, mode="nearest")
    right = map_coordinates(smooth, [y - radius * dy, x - radius * dx], order=1, mode="nearest")
    bed = height.ravel()
    confinement = np.clip(np.minimum(left, right) - bed, 0, 180)
    window = np.zeros(height.shape, dtype=bool)
    window[metric_window(n, pitch, 6900)] = True
    clear = window.ravel() & ~binary_dilation(protected, iterations=max(1, round(96 / pitch))).ravel()
    eligible = clear & (discharge >= 1.5e6)
    low, high = bed + 2 - max_cut, bed + 2 + max_fill
    winner, best_score = None, 0.
    # The endpoint bounds keep the graded reach near its original bed as it
    # joins unmodified terrain. Interior bounds are enforced against real
    # elevations, including the cells that priority flood would raise.
    for head in np.flatnonzero(eligible):
        i, distance, walls = head, 0., 0.
        minimum, maximum = bed[i] - 5, bed[i] + 7
        path = [i]
        while next_node[i] != i and eligible[next_node[i]]:
            j = next_node[i]
            step = pitch * (1.4142135623730951 if y[i] != y[j] and x[i] != x[j] else 1)
            minimum = max(low[j], minimum - maximum_grade * step)
            maximum = min(high[j], maximum - .00015 * step)
            if minimum > maximum:
                break
            i = j
            path.append(i)
            distance += step
            walls += confinement[i] * step
            if distance < 1050 or minimum > bed[i] + 7 or maximum < bed[i] - 5:
                continue
            score = distance * (.26 + walls / (100 * distance)) * min(2.2, (discharge[i] / 4e6)**.2)
            if score > best_score:
                best_score = score
                winner = path.copy()
    if winner is None:
        raise ValueError("The crop has no kilometre-long supported reach under these excavation and grade limits.")
    route = np.asarray(winner)
    path = np.column_stack((y[route], x[route])) * pitch
    return path, discharge[route], np.maximum(filled - smooth.ravel(), 0)[route], confinement[route]


def bounded_grade(distance, bed, max_cut, max_fill, max_grade):
    low = bed + 2 - max_cut
    high = bed + 2 + max_fill
    low[[0, -1]] = bed[[0, -1]] - 5
    high[[0, -1]] = bed[[0, -1]] + 7
    spans = np.diff(distance)
    for i, ds in enumerate(spans, start=1):
        low[i] = max(low[i], low[i - 1] - max_grade * ds)
        high[i] = min(high[i], high[i - 1] - .00015 * ds)
    if np.any(low > high):
        raise ValueError("Smoothed alignment no longer fits the grade bounds.")
    targets = gaussian_filter1d(bed, 130 / np.median(spans), mode="nearest") + 2
    stage = targets.copy()
    for _ in range(5):
        stage[-1] = np.clip(targets[-1], low[-1], high[-1])
        for i in range(stage.size - 2, -1, -1):
            ds = spans[i]
            minimum = max(low[i], stage[i + 1] + .00015 * ds)
            maximum = min(high[i], stage[i + 1] + max_grade * ds)
            stage[i] = np.clip(targets[i], minimum, maximum)
        targets = gaussian_filter1d(stage, 55 / np.median(spans), mode="nearest")
    return stage


def terrain_alignment(terrain, height, route, forbidden, freedom=24):
    """Relax the selected route within its corridor using the existing terrain."""
    arc = np.r_[0, np.cumsum(np.linalg.norm(np.diff(route, axis=0), axis=1))]
    travel = np.linspace(0, arc[-1], int(np.ceil(arc[-1] / 28)) + 1)
    line = np.column_stack([np.interp(travel, arc, coord) for coord in route.T])
    line = gaussian_filter1d(line, 58 / np.median(np.diff(travel)), axis=0, mode="nearest")
    line[[0, -1]] = route[[0, -1]]
    north, east = np.gradient(line, axis=0).T
    normal = np.stack((east, -north), axis=1) / np.maximum(np.hypot(north, east)[:, None], 1e-6)
    offsets = np.arange(-168, 169, 21)
    samples = line[:, None, :] + offsets[None, :, None] * normal[:, None, :]
    y, x = np.moveaxis(samples / terrain.dx, -1, 0)
    base = gaussian_filter(height, 22 / terrain.dx)
    h = map_coordinates(base, [y, x], order=1, mode="nearest")
    walls = []
    for side in (-1, 1):
        probe = samples + side * 150 * normal[:, None, :]
        walls.append(map_coordinates(base, np.moveaxis(probe / terrain.dx, -1, 0), order=1, mode="nearest"))
    confinement = np.clip(np.minimum(*walls) - h, -45, 75)
    reference = gaussian_filter1d(h[:, len(offsets) // 2], 2, mode="nearest")
    elevation = h - reference[:, None]
    cost = .09 * np.maximum(elevation, 0)**2 + .04 * np.minimum(elevation, 0)**2
    cost += (offsets[None, :] / freedom)**2 - .18 * confinement
    cost[map_coordinates(forbidden.astype(float), [y, x], order=0, mode="nearest") > 0] = np.inf
    change = offsets[:, None] - offsets[None, :]
    transitions = (change / 14)**2
    centre = len(offsets) // 2
    scores = np.full_like(offsets, np.inf, dtype=float)
    scores[centre] = 0
    parents = []
    for row in cost[1:]:
        choices = scores[:, None] + transitions
        parent = np.argmin(choices, axis=0)
        scores = choices[parent, np.arange(len(offsets))] + row
        parents.append(parent)
    if not np.isfinite(scores[centre]):
        raise ValueError("There is no continuous alignment clear of the protected outlet tracks.")
    track = [centre]
    for parent in parents[::-1]:
        track.append(parent[track[-1]])
    path = samples[np.arange(len(travel)), track[::-1]]
    return travel, path


def profile_for(terrain, height, route, discharge, max_cut, max_fill, max_grade, smoothing, alignment=None):
    arc = np.r_[0, np.cumsum(np.linalg.norm(np.diff(route, axis=0), axis=1))]
    s = np.linspace(0, arc[-1], int(np.ceil(arc[-1] / 6)) + 1)
    route_distance, vertices = (arc, route) if alignment is None else alignment
    path = np.column_stack([np.interp(s, route_distance, axis) for axis in vertices.T])
    path = gaussian_filter1d(path, smoothing / np.median(np.diff(s)), axis=0, mode="nearest")
    positions = path.T / terrain.dx
    bed = map_coordinates(height, positions, order=1)
    s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    stage = bounded_grade(s, bed, max_cut, max_fill, max_grade)
    dy, east = np.gradient(path, axis=0).T
    normal = np.stack((east, -dy), axis=1) / np.maximum(np.hypot(dy, east)[:, None], 1e-6)
    flow = np.interp(np.linspace(0, arc[-1], len(path)), arc, discharge)
    rock = map_coordinates(terrain.erodibility, positions, order=1)
    width = 90 * np.clip((flow / 5e6)**.23, .62, 1.65) * np.clip(rock, .73, 1.25)
    shoulders = [
        map_coordinates(height, (path + side * (width + 160)[:, None] * normal).T / terrain.dx, order=1)
        for side in (-1, 1)
    ]
    channel_width = np.clip(20 * (flow / 4e6)**.31, 13, 37)
    if alignment is not None:
        grade = gaussian_filter1d(-np.gradient(stage, s), 9, mode="nearest")
        channel_width *= np.clip((.044 / (.012 + grade))**.17, .74, 1.24) * np.clip(rock, .78, 1.08)
    return {
        "path": path, "distance": s, "stage": stage, "normal": normal,
        "half_floor": width, "bank_offset": np.clip(gaussian_filter1d((shoulders[0] - shoulders[1]) / 200, 11), -.28, .28),
        "apron_width": np.clip(105 + .7 * (np.minimum(*shoulders) - stage), 100, 240),
        "apron_grade": np.clip(.54 / np.clip(rock, .65, 1.35), .4, .79),
        "half_water": channel_width,
        "depth": np.clip(1.6 + (flow / 4e6)**.25, 2, 3.5),
        "taper": smoothstep(np.minimum(s, s[-1] - s) / min(375, .24 * s[-1])),
    }, bed


def variable_walls(terrain, source, profile):
    """Tie each side of a trough to the existing shoulder at several setbacks."""
    path = profile["path"]
    floor = profile["half_floor"]
    normal = profile["normal"]
    stage = profile["stage"]
    pitch = terrain.dx
    step = np.median(np.diff(profile["distance"]))
    broad = gaussian_filter(source, 32 / pitch)
    side_fields = []
    for side in (-1, 1):
        setbacks = np.array([75, 160, 290, 450])
        cross = path[:, None, :] + side * (floor[:, None] + setbacks[None, :])[:, :, None] * normal[:, None, :]
        at = np.moveaxis(cross / pitch, -1, 0)
        relative = map_coordinates(broad, at, order=1, mode="nearest") - stage[:, None]
        relative = gaussian_filter1d(relative, 45 / step, axis=0)
        strength = np.clip(1.6 - map_coordinates(terrain.erodibility, at, order=1, mode="nearest"), .25, 1.)
        rise = np.clip(relative[:, 2], 12, 245)
        width = np.clip(225 + .73 * rise - .62 * relative[:, 0], 135, 420)
        rock = np.clip(np.mean(strength, axis=1) * .9 + np.maximum(relative[:, 1], 0) / 240, .26, .94)
        side_fields.append((rise, width, rock))
    rise, width, rock = [np.column_stack(values) for values in zip(*side_fields)]

    # Where the old bottom is asymmetric, place the smaller river toward that
    # side of the trough. Its stage and bed are sampled along the shifted axis.
    step_out = .67 * floor[:, None] * normal
    low = map_coordinates(broad, (path - step_out).T / pitch, order=1, mode="nearest")
    high = map_coordinates(broad, (path + step_out).T / pitch, order=1, mode="nearest")
    room = np.maximum(.6 * floor - profile["half_water"], 0)
    offset = room * np.tanh(gaussian_filter1d(low - high, 46 / step) / 20) * profile["taper"]
    river = path + offset[:, None] * normal
    return {**profile, "wall_rise": rise, "wall_width": width,
            "wall_rock": rock, "river_path": river}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("samples", type=Path)
    p.add_argument("erosion", type=Path)
    p.add_argument("parent", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--max-cut", type=float, default=55.)
    p.add_argument("--max-fill", type=float, default=28.)
    p.add_argument("--max-grade", type=float, default=.155)
    args = p.parse_args()
    values = np.array([args.max_cut, args.max_fill, args.max_grade])
    if not np.isfinite(values).all() or min(values) <= 0:
        p.error("The bounds must be finite positive values.")
    terrain = Terrain(args.samples, forcing=Forcing(regional_transport=True))
    before, solve = read_run(args.erosion)
    runoff = supply(terrain, args.parent, args.erosion, solve)
    _, _, receiver, order = drainage(terrain, before)
    protected = outlet_protection(terrain, receiver, order)
    route, discharge, spill, confinement = choose_reach(terrain, before, runoff, protected,
                                                        args.max_cut, args.max_fill, args.max_grade)
    profile, bed = profile_for(terrain, before, route, discharge, args.max_cut, args.max_fill, args.max_grade, 18.)
    args.output.mkdir(parents=True, exist_ok=True)
    climate = tuple(terrain.samples[:, :, channel] for channel in (6, 5, 7))

    def asset(key, height, wet=terrain.water, level=terrain.level):
        return render_asset(args.output, key, height, level, wet, *climate, terrain.dx)

    series = {"proto": {"title": "Prior terrain", "render": asset("proto", before)}}
    cases = [("valley", "Graded valley", 1., profile), ("trough", "Curved apron", 1.65, profile)]
    try:
        alignment = terrain_alignment(terrain, before, route, binary_dilation(protected, iterations=3))
        aligned, aligned_bed = profile_for(terrain, before, route, discharge, args.max_cut, args.max_fill,
                                           args.max_grade, 29., alignment=alignment)
        cases.append(("aligned", "Terrain-following trough", 1.65, aligned))
        position = aligned["path"]
        centreline_change = [float(value) for value in np.percentile(aligned["stage"] - aligned_bed, [0, 50, 100])]
    except ValueError as error:
        print(f"Alignment rejected. {error}")
        position = profile["path"]
        centreline_change = None
    curved, smoothing = cases[-1][3], None
    try:
        wider_alignment = terrain_alignment(terrain, before, route, binary_dilation(protected, iterations=3),
                                            freedom=56)
    except ValueError:
        wider_alignment = None
    if wider_alignment is not None:
        for smoothing in (92., 62., 48.):
            try:
                curved, _ = profile_for(terrain, before, route, discharge, args.max_cut, args.max_fill,
                                        args.max_grade, smoothing, alignment=wider_alignment)
                break
            except ValueError:
                smoothing = None
    variable = variable_walls(terrain, before, curved)
    cases.append(("variable", "Variable bedrock walls", 1.65, variable))
    for key, title, power, section in cases:
        candidate = {**section, "apron_power": power, "wall_detail": .6 if power > 1 else 0.}
        height, level, wet, measures, pose, _ = construct(terrain, before, runoff, profile=candidate)
        series[key] = {"title": title, "render": asset(key, height, wet, level), "measures": measures}
        if key == "variable":
            measures["wallRise10thTo90thM"] = np.percentile(section["wall_rise"], [10, 90], axis=0).T.tolist()
            measures["wallWidth10thTo90thM"] = np.percentile(section["wall_width"], [10, 90], axis=0).T.tolist()
    result = {
        "site": terrain.meta["name"], "siteId": terrain.meta["id"], "biome": terrain.meta["biome"],
        "radius": terrain.meta["radius"], "groundPose": pose, "series": series,
        "solve": solve,
        "detailFocus": np.clip(position[len(position) // 2, ::-1] - (before.shape[0] - 1) * terrain.dx / 2,
                               -1940, 1940).tolist(),
        "design": {"cutLimitM": args.max_cut, "fillLimitM": args.max_fill, "maxGrade": args.max_grade,
                   "axisStageMinusOriginalM": [float(v) for v in np.percentile(profile["stage"] - bed, [0, 50, 100])],
                   "virtualFillOnPriorAxisM": [float(v) for v in np.percentile(spill, [50, 90, 100])],
                   "medianBankReliefM": float(np.median(confinement)),
                   "alignedAxisStageMinusOriginalM": centreline_change, "variableAxisSmoothingM": smoothing},
        "profile": {key: value.tolist() for key, value in variable.items()},
    }
    (args.output / "metrics.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    main()
