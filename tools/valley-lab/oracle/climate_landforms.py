"""Offline bedrock, sediment and glacial terrain controls for the planet cascade."""
import fastscapelib as fs
import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, gaussian_filter1d, label, map_coordinates
from scipy.spatial import cKDTree

from floor import drainage
from network_floor import smootherstep


def flow_distance(terrain, guide, points=None):
    pitch = terrain.dx
    path = np.column_stack(np.unravel_index(guide, terrain.base.shape)).astype(float) * pitch
    s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    if points is None:
        points = np.moveaxis(np.indices(terrain.base.shape, dtype=np.float32), 0, -1) * pitch
    return path, s, *cKDTree(path).query(points)


def distance_to_line(path, points):
    """Continuous projection onto segments adjoining each nearest vertex."""
    _, vertex = cKDTree(path).query(points)
    offset = np.zeros_like(vertex, dtype=float)
    best = np.full(vertex.shape, np.inf)
    for shift in (-1, 0):
        start = np.clip(vertex + shift, 0, len(path) - 2)
        delta = path[start + 1] - path[start]
        relative = points - path[start]
        phase = np.clip(np.einsum("...k,...k->...", relative, delta) /
                        np.maximum(np.einsum("...k,...k->...", delta, delta), 1e-7), 0., 1.)
        away = relative - phase[..., None] * delta
        distance = np.einsum("...k,...k->...", away, away)
        offset = np.where(distance < best, start + phase, offset)
        best = np.minimum(best, distance)
    return np.sqrt(best), offset


def evolve(terrain, source, guide, climate_runoff, style, years, step):
    """Develop tributaries against a prescribed base level using implicit stream power."""
    n, pitch = len(source), terrain.dx
    path, along, distance, nearest = flow_distance(terrain, guide)
    fixed = terrain.rim | terrain.water
    trunk = distance <= pitch * 1.1
    pinned = fixed | trunk
    grid = fs.RasterGrid(source.shape, [pitch, pitch], fs.NodeStatus.FIXED_VALUE)
    flow = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.MultiFlowRouter(8.)])
    flow.base_levels = np.flatnonzero(pinned)
    erodibility = terrain.erodibility
    rough_rock = gaussian_filter(erodibility, 135 / pitch)
    # Retain the mapped rock provinces and a small amount of their finer
    # variation. This coefficient is persistent through a simulation.
    relief = terrain.relief
    natural_fractures = terrain.samples[:, :, 11] - terrain.samples[:, :, 10]
    rock = np.clip((.50 + .55 * rough_rock)**2 + .52 * (erodibility - rough_rock)
                   + .40 * gaussian_filter(natural_fractures, 160 / pitch), .26, 2.0)
    k = {"bedrock": 1.7e-6, "badlands": 2.1e-6, "gorges": 2.4e-6, "benches": 1.65e-6}[style]
    eroder = fs.SPLEroder(flow, np.where(pinned, 0., k * rock), .5, 1.)
    diffusion = fs.DiffusionADIEroder(grid, .005 if style in ("badlands", "gorges") else .018)
    height = source.copy()
    bed = gaussian_filter1d(source.ravel()[guide], 70 / pitch, mode="nearest")
    # The guide supplies a low floor even where the source hillslope crosses
    # its thalweg. The source rock remains everywhere beyond the valley.
    cut = {"bedrock": 14., "badlands": 21., "gorges": 37., "benches": 16.}[style]
    grade = bed - cut * smootherstep(along / 1200)
    tails = (along[-1] - along) / 780
    grade = bed + (grade - bed) * smootherstep(tails)
    net_diff = {"bedrock": .13, "badlands": .05, "gorges": .11, "benches": .08}[style]
    protection = smootherstep(distance / (170 if style == "bedrock" else 120))
    initial = np.where(fixed, source, source + (grade[nearest] - bed[nearest]) * (1 - protection))
    height[:] = initial
    headwater = np.clip(23_000 + 40_000 * (rock - 1.), 14_000, 80_000)
    uplift = terrain.uplift + (1. if style == "bedrock" else .6) * 1.3e-4 * smootherstep((relief - 95.) / 195.)
    runoff = climate_runoff / max(.05, float(np.median(climate_runoff[~fixed])))
    for age in range(0, years, step):
        span = min(step, years - age)
        height[~pinned] += uplift[~pinned] * span
        if style == "benches" and age >= .62 * years:
            height[trunk & ~fixed] = initial[trunk & ~fixed] - 12
        hydrology = np.where(terrain.water, terrain.level, height)
        flow.update_routes(hydrology)
        q = np.maximum(flow.accumulate(runoff) - headwater, 0.)
        lowering = eroder.erode(hydrology, q, span)
        height[~pinned] -= lowering[~pinned]
        smooth = diffusion.erode(height, span)
        height[~pinned] -= smooth[~pinned] * (1 + net_diff * rock[~pinned])
        terrain.constrain(height)
        height[fixed] = source[fixed]
    return height


def linked_patches(mask, source, pitch, minimum_area):
    regions, _ = label(mask, structure=np.ones((3, 3), dtype=int))
    keep = np.bincount(regions[source], minlength=int(regions.max()) + 1) > 0
    keep &= np.bincount(regions.ravel()) * pitch**2 >= minimum_area
    keep[0] = False
    return keep[regions]


def captured_gullies(terrain, height, guide):
    pitch = terrain.dx
    hydraulic = np.maximum(gaussian_filter(np.where(terrain.water, terrain.level, height), 24 / pitch),
                           terrain.floor + .01)
    _, area, receiver, order = drainage(terrain, hydraulic, fixed=guide)
    captured = np.zeros(height.size, dtype=bool)
    captured[guide] = True
    for node in order:
        captured[node] |= captured[receiver[node]]
    gradient = np.hypot(*np.gradient(gaussian_filter(height, 40 / pitch), pitch))
    upland = (terrain.relief > 110.) & (gradient > .19) & ~terrain.water
    return area.reshape(height.shape), captured.reshape(height.shape), upland


def widen_gullies(terrain, height, guide):
    """Allow steep walls to retreat around developed, captured tributary valleys."""
    area, captured, upland = captured_gullies(terrain, height, guide)
    axes = (area > 165_000) & captured & upland
    if not axes.any():
        return height
    pitch = terrain.dx
    distance, nearest = distance_transform_edt(~axes, sampling=pitch, return_indices=True)
    nearest = tuple(nearest)
    bed = gaussian_filter(height, 19 / pitch)[nearest]
    source_area = area[nearest]
    soft = np.clip(terrain.erodibility[nearest], .58, 1.37)
    width = np.clip(140 + 45 * np.log1p(source_area / 2e5), 140, 310) * soft
    shore = smootherstep(distance_transform_edt(~terrain.water, sampling=pitch) / 160)
    local = distance / width
    height_change = np.clip((14 + 22 * np.log1p(source_area / 2e5)) * soft, 16, 69)
    support = (1 - smootherstep((local - .35) / .88)) * shore
    shape = bed - height_change + (1.18 / soft) * width * (.76 * local**1.6)
    cut = gaussian_filter(support * np.clip(height - shape, 0, 180), 22 / pitch)
    out = height - cut
    terrain.constrain(out)
    out[~terrain.active] = height[~terrain.active]
    return out


def fjord(terrain, source, guide, style):
    """Fit a glacial trough to the routed outlet and flood its connected marine bed."""
    pitch = terrain.dx
    points = np.moveaxis(np.indices(source.shape, dtype=np.float32), 0, -1) * pitch
    original, s, _, _ = flow_distance(terrain, guide, points=np.empty((0, 2)))
    slope_spacing = np.median(np.diff(s))
    h = gaussian_filter(source, 35 / pitch)
    path = gaussian_filter1d(original, 143 / slope_spacing, axis=0, mode="nearest")
    path[[0, -1]] = original[[0, -1]]
    derivative = np.gradient(path, axis=0)
    tangent = derivative / np.maximum(np.linalg.norm(derivative, axis=1, keepdims=True), .01)
    normal = tangent[:, ::-1] * np.array([1., -1.])
    distance, station = distance_to_line(path, points)
    vertex = np.arange(len(path))
    def interpolate(values):
        return np.interp(station, vertex, values)

    centre = np.stack([interpolate(axis) for axis in path.T], axis=-1)
    normals = np.stack([interpolate(axis) for axis in normal.T], axis=-1)
    cross = np.einsum("ijk,ijk->ij", points - centre, normals)
    shoulders = np.stack([map_coordinates(h, ((path + side * normal * 660) / pitch).T,
                                          order=1, mode="nearest") for side in (-1, 1)], axis=1)
    original_bed = map_coordinates(h, (path / pitch).T, order=1, mode="nearest")
    rock = map_coordinates(terrain.erodibility, (path / pitch).T, order=1, mode="nearest")
    # Progress is a proxy for accumulated ice supply from the upper valley.
    progress = s / s[-1]
    ice_flux = .35 + .65 * np.sqrt(progress)
    bed = gaussian_filter1d(original_bed, 380 / slope_spacing, mode="nearest")
    if style != "ice":
        # Head remains high, the basin overdeepens inland, and the marine sill
        # stays submerged. Force an open ocean connection along the final reach.
        retreat = smootherstep((progress - .30) / .53)
        basin = 35 + 83 * np.sin(np.clip((progress - .55) / .45, 0, 1) * np.pi)**2
        bed = bed * (1 - retreat) + (terrain.sea - basin) * retreat
    else:
        bed -= 76 * ice_flux * smootherstep(progress / .18)
    broadening = .85 + .15 * np.clip(rock, .45, 1.35)
    width = (205 + 510 * ice_flux) * broadening
    shoulder = np.where(cross > 0, interpolate(shoulders[:, 1]), interpolate(shoulders[:, 0]))
    floor = interpolate(bed)
    rim = np.maximum(shoulder - floor, 32.)
    confinement = np.clip(rim / 340, .40, 1.5)
    halfwidth = interpolate(width) * (1.16 - .16 * confinement)
    r = distance / halfwidth
    wall = floor + rim * np.clip(r, 0, 1.35)**(2.25 + .18 * confinement)
    # Preserve rock roughness in the higher walls and the original rock spurs
    # outside the ice stream. Existing hypsometry controls wall height.
    wall += smootherstep((r - .42) / .70) * (source - h) * .68
    depression = np.maximum(source - wall, 0)
    cut = depression * (1 - smootherstep((r - .84) / .60))
    if style == "hanging":
        # Scour subsidiary valleys at their confluence. Hard flanks upstream
        # keep their height relative to the more deeply incised main trough.
        _, area, receiver, order = drainage(terrain, h)
        trace = np.zeros(receiver.size, dtype=np.float32)
        inner = (r.ravel() < .65)
        for cell in order:
            out = receiver[cell]
            if cell != out:
                trace[cell] = pitch + trace[out] if not inner[cell] and (trace[out] or inner[out]) else 0.
        a = (trace > 0) & (trace < 1150) & (area > 6e5)
        if a.any():
            tributaries = distance_transform_edt(~a.reshape(source.shape), sampling=pitch)
            draw = (1 - smootherstep(tributaries / 120)) * smootherstep((r - .35) / .8)
            cut = np.maximum(cut, draw * np.clip((h - floor) * .23, 0, 74))
    protection = terrain.lake | (terrain.floor > terrain.sea + .01) | terrain.rim
    cut = gaussian_filter(cut, 28 / pitch)
    height = source - cut
    height[protection] = source[protection]
    marine = linked_patches((height < terrain.sea) & ~terrain.lake, terrain.ocean, pitch, 300.)
    isolated = (height < terrain.sea) & ~marine & ~terrain.water
    height[isolated] = terrain.sea + .01
    wet = terrain.water | marine
    stage = np.where(marine, terrain.sea, terrain.level)
    return height, stage, wet, {
        "newSeaKm2": float((marine & ~terrain.ocean).sum() * pitch**2 / 1e6),
        "newSeaReachM": float(np.max(s[-1] - interpolate(s)[marine & ~terrain.ocean], initial=0)),
        "maximumTroughCutM": float(cut[~protection].max(initial=0)),
        "changedAuthoredLakeSamples": int(np.count_nonzero(height[terrain.lake] != source[terrain.lake])),
    }


def surface_relaxation(terrain, base, kind):
    """Compare mapped scree creep, ice scour and directional outwash."""
    pitch = terrain.dx
    broad = gaussian_filter(base, 160 / pitch)
    residual = base - broad
    if kind == "scree":
        slope = np.hypot(*np.gradient(broad, pitch))
        soft = 1 - .6 * np.clip(terrain.erodibility / 1.35, 0., 1.)
        smooth = gaussian_filter(base, 42 / pitch)
        out = base + soft * smootherstep((slope - .35) / .65) * (smooth - base)
    else:
        # Isotropic abrasion versus the longer transport distance along
        # local down-ice slope. Derive the direction from the landform.
        smooth = gaussian_filter(base, 80 / pitch)
        sy, sx = np.gradient(gaussian_filter(base, 520 / pitch), pitch)
        norm = np.maximum(np.hypot(sy, sx), .025)
        displacement = (85 if kind == "drumlins" else 160) / pitch
        y, x = np.indices(base.shape, dtype=float)
        up = map_coordinates(smooth, [y + sy / norm * displacement, x + sx / norm * displacement], order=1)
        down = map_coordinates(smooth, [y - sy / norm * displacement, x - sx / norm * displacement], order=1)
        blend = smootherstep((.25 - norm) / .22)
        scour = .74 * residual + .26 * (base - (up + down + 2 * smooth) / 4)
        out = base - blend * scour
        if kind == "outwash":
            out += 1.75 * blend * smootherstep((broad - base) / 9)
    terrain.constrain(out)
    out[~terrain.active] = base[~terrain.active]
    return out


def fan_deposition(terrain, base, graph):
    """Deposit wedges below tributaries when confinement opens onto the main valley."""
    pitch = terrain.dx
    n = len(base)
    proposed = np.zeros_like(base)
    target = np.flatnonzero(graph.channel & (graph.joins >= 2))
    for node in target:
        src = np.flatnonzero(graph.channel & (graph.receiver == node))
        if src.size < 2:
            continue
        tributary = src[np.argmin(graph.discharge[src])]
        y, x = divmod(node, n)
        yy, xx = divmod(int(tributary), n)
        dy, east = y - yy, x - xx
        direction = np.array([dy, east]) / np.hypot(dy, east)
        grade = (base[yy, xx] - base[y, x]) / (pitch * np.hypot(dy, east))
        if grade < .02 or graph.discharge[tributary] > .52 * graph.discharge[node]:
            continue
        radius = int(np.ceil(400 / pitch))
        region = np.s_[max(0, y-radius):y+radius+1, max(0, x-radius):x+radius+1]
        r, c = np.indices(base[region].shape)
        m, p = (r + region[0].start - y) * pitch, (c + region[1].start - x) * pitch
        forward = m * direction[0] + p * direction[1]
        sideways = abs(m * direction[1] - p * direction[0])
        pattern = (smootherstep((forward + 20) / 85) * (1 - smootherstep((forward - 150) / 250))
                   * (1 - smootherstep(sideways / (72 + .40 * np.maximum(forward, 0.)))))
        deposit = np.minimum(np.clip(grade * 38, 1.5, 7.5) * pattern, np.maximum(base[y, x] + 5.5 - base[region], 0))
        proposed[region] = np.maximum(proposed[region], deposit)
    proposed[~terrain.active] = 0
    return base + proposed
