"""Measure reference terrain and observed warm-river planforms on one lattice."""
import argparse
from hashlib import file_digest
import json
from pathlib import Path

import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.warp import reproject, transform
from scipy.ndimage import (binary_closing, distance_transform_edt, gaussian_filter, gaussian_filter1d, label,
                           map_coordinates, minimum_filter)
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree

from compare import drainage, gully_spacing, render_asset


REFERENCES = (
    ("beni", "Rio Beni below Rurrenabaque", -14.418, -67.547, "S15_00_W068_00", "70W_10S", 19),
    ("madre", "Alto Madre de Dios at Shintuya", -12.659, -71.274, "S13_00_W072_00", "80W_10S", 19),
    ("huallaga", "Huallaga below Tocache", -8.157, -76.48, "S09_00_W077_00", "80W_0N", 18),
)
DX = 32
SIZE = 513


def read_local(path, bounds, crs, method):
    result = np.full((SIZE, SIZE), np.nan, dtype=np.float32)
    with rasterio.open(path) as source:
        reproject(rasterio.band(source, 1), result, src_nodata=source.nodata, dst_nodata=np.nan,
                  dst_transform=from_origin(*bounds, DX, DX), dst_crs=crs, resampling=method)
    return result


def arclength(line):
    return np.r_[0., np.cumsum(np.linalg.norm(np.diff(line, axis=0), axis=1))]


def resample(line, spacing):
    s = arclength(line)
    positions = np.linspace(0., s[-1], max(3, round(s[-1] / spacing) + 1))
    return np.column_stack([np.interp(positions, s, dimension) for dimension in line.T]), positions


def visible_channel(wet, height):
    # Close single missed observations, then find a line along the largest
    # observed water network. Cross-sections still use the original mask.
    wet = wet.copy()
    wet[1:-1, 1:-1] |= binary_closing(wet, structure=np.ones((3, 3)))[1:-1, 1:-1]
    parts, _ = label(wet, np.ones((3, 3)))
    count = np.bincount(parts.ravel())[1:]
    if not count.size or count.max() < 30:
        raise ValueError("The reference contains no connected observed river.")
    channel = parts == (1 + count.argmax())
    depth = distance_transform_edt(channel, sampling=DX)
    p = np.column_stack(np.nonzero(channel))
    ids = np.full(channel.shape, -1, dtype=np.int32)
    ids[channel] = np.arange(len(p))
    radius = depth[channel]
    rows, cols, weights = [], [], []
    for offset in ((-1,-1), (-1,0), (-1,1), (0,-1), (0,1), (1,-1), (1,0), (1,1)):
        q = p + offset
        inside = np.flatnonzero(np.all((q >= 0) & (q < len(wet)), axis=1))
        dest = ids[tuple(q[inside].T)]
        a, b = inside[dest >= 0], dest[dest >= 0]
        rows.append(a)
        cols.append(b)
        weights.append(np.hypot(*offset) * (1 + 2 * (DX / np.minimum(radius[a], radius[b]))**1.4))
    graph = coo_matrix((np.concatenate(weights), (np.concatenate(rows), np.concatenate(cols))),
                       shape=(len(p), len(p))).tocsr()
    shore = np.flatnonzero((p.min(axis=1) < 6) | (p.max(axis=1) >= len(wet) - 6))
    candidates = shore if shore.size else np.arange(len(p))
    initial = int(candidates[np.argmax(dijkstra(graph, indices=int(candidates[0]))[candidates])])
    distances, parent = dijkstra(graph, indices=initial, return_predecessors=True)
    end = int(candidates[np.argmax(distances[candidates])])
    path = [end]
    while path[-1] != initial:
        path.append(parent[path[-1]])
    centre = p[path]
    h = height[tuple(centre.T)]
    if np.median(h[:12]) < np.median(h[-12:]):
        centre = centre[::-1]
    centre, s = resample(centre * DX, DX)
    centre = gaussian_filter1d(centre, 1.65, axis=0)
    half_width = np.maximum(DX / 2., map_coordinates(depth, (centre / DX).T, order=1) - DX * .42)
    return centre, 2 * half_width, channel


def bend_statistics(bends):
    return {"bendCount": len(bends),
            "wavelengthOverWidth": float(np.median(bends[:, 0])) if len(bends) else None,
            "amplitudeOverWidth": float(np.median(bends[:, 1])) if len(bends) else None,
            "wavelengthCV": float(np.std(bends[:, 0])/np.mean(bends[:, 0])) if len(bends) >= 3 else None,
            "amplitudeCV": float(np.std(bends[:, 1])/np.mean(bends[:, 1])) if len(bends) >= 3 else None,
            "skewMedian": float(np.median(bends[:, 2])) if len(bends) else None,
            "skewAbsMedian": float(np.median(abs(bends[:, 2]))) if len(bends) else None}


def planform(path, width, stage=None):
    """Two successive inflections span a bend. Measure amplitude and skew locally."""
    original_arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    w = float(np.median(width))
    path, s = resample(path, min(24., max(4., w / 6)))
    pitch = s[1] - s[0]
    smoothed = gaussian_filter1d(path, max(1, .45 * w / pitch), axis=0, mode="nearest")
    dy, dx = np.gradient(smoothed, pitch, axis=0).T
    theta = np.unwrap(np.arctan2(dy, dx))
    curvature = np.gradient(theta, pitch)
    inflections = np.flatnonzero(curvature[1:] * curvature[:-1] <= 0)
    bends = []
    for a, b in zip(inflections[:-1], inflections[1:]):
        chord = smoothed[b] - smoothed[a]
        length = np.linalg.norm(chord)
        if s[b] - s[a] < 2.4 * w or length < 1.5 * w:
            continue
        normal = np.array([chord[1], -chord[0]]) / length
        excess = (smoothed[a:b+1] - smoothed[a]) @ normal
        apex = int(np.argmax(abs(excess)))
        if abs(excess[apex]) < .39 * w:
            continue
        station = (smoothed[a+apex] - smoothed[a]) @ (chord / length) / length
        bends.append((2 * length / w, abs(excess[apex]) / w, 2 * station - 1, float(s[a]), float(s[b])))
    b = np.asarray(bends).reshape(-1, 5)
    intervals = [min(s[-1], start+3000.) for start in np.arange(0., max(1., s[-1]-1200.), 1500.)]
    starts = [max(0., end-3000.) for end in intervals]
    sinuosity = [float((end-start)/max(np.linalg.norm(path[np.searchsorted(s,end)] -
                  path[np.searchsorted(s,start)]), 1)) for start,end in zip(starts, intervals)]
    result = {"widthMedianM": w, "lengthM": float(s[-1]), "sinuosity": float(np.median(sinuosity)),
              **bend_statistics(b), "bends": b.tolist()}
    if stage is not None:
        # A gorge bend fixed by its bedrock valley can be much larger than
        # bends of a migrating floodplain channel. Keep both populations.
        half_support, grade_limit = 450., .008
        centre = b[:, 3:5].mean(axis=1)
        first = np.maximum(0., centre - half_support)
        last = np.minimum(original_arc[-1], centre + half_support)
        support = (last - first) >= half_support
        known = np.isfinite(stage)
        if known.any():
            grade = np.full(len(b), np.inf)
            grade[support] = abs(np.interp(last[support], original_arc[known], stage[known]) -
                                 np.interp(first[support], original_arc[known], stage[known])) / (last - first)[support]
            gentle = grade <= grade_limit
        else:
            gentle = np.zeros(len(b), dtype=bool)
        alluvial = b[gentle, :3].copy()
        if len(alluvial):
            before = np.searchsorted(original_arc, b[gentle, 3], side="left")
            after = np.searchsorted(original_arc, b[gentle, 4], side="right")
            local_width = np.array([np.median(width[a:max(a + 1, z)]) for a, z in zip(before, after)])
            alluvial[:, :2] *= (w / local_width)[:, None]
        result["lowGradient"] = {**bend_statistics(alluvial), "gradeLimit": grade_limit,
                                 "gradeSupportM": 2 * half_support, "otherBends": int(len(b)-len(alluvial))}
    return result


def ground_cameras(height, line, dx=DX, count=1):
    """Stand downstream and on the plain side of a mountain-front reach."""
    half = (len(height) - 1) * dx / 2
    points, arc = resample(line, 100.)
    smooth = gaussian_filter(height, 145 / dx)
    axis = np.column_stack(np.nonzero(np.ones_like(height, dtype=bool))) * dx
    distance, index = cKDTree(points).query(axis)
    bed = map_coordinates(smooth, (points / dx).T, order=1)
    hill = (smooth.ravel() > bed[index] + 170.) & (distance > 320.)
    front = cKDTree(axis[hill])
    near, target = front.query(points)
    margin = np.max(abs(points - half), axis=1)
    eligible = (margin < half - 2200.)
    rank = np.minimum(near, 5000.) + .45 * margin
    order = np.argsort(rank)
    selected = []
    for chosen in order[eligible[order]]:
        if not all(abs(arc[chosen] - arc[i]) >= 2100 for i in selected):
            continue
        selected.append(chosen)
        if len(selected) == count:
            break
    if not selected:
        selected.append(int(np.argmin(margin)))
    poses = []
    for chosen in selected:
        origin = points[chosen]
        direction = (origin - front.data[target[chosen]]) if len(front.data) else np.array([1., 0.])
        behind = np.searchsorted(arc, arc[chosen] - 1320.)
        if arc[chosen] < 850.:
            behind = min(len(arc) - 1, np.searchsorted(arc, arc[chosen] + 1320.))
        tangent = points[behind] - origin
        direction /= max(np.linalg.norm(direction), 1.)
        tangent /= max(np.linalg.norm(tangent), 1.)
        sight = .24 * direction + .94 * tangent
        yaw = float(np.arctan2(sight[1], sight[0]))
        poses.append([yaw, 1360., float(origin[1] - half), float(origin[0] - half), 170.])
    return poses


def terrain_metrics(height, level, wet, line, dx=DX):
    y, x = np.indices(height.shape)
    pos = np.column_stack((y.ravel(), x.ravel())) * dx
    proximity, _ = cKDTree(line).query(pos)
    smooth = gaussian_filter(height, 48. / dx)
    # Delineate the massif from relief above its own regional piedmont.
    # Extending the river into its headwaters leaves this region unchanged.
    base_radius = 2400.
    regional_floor = minimum_filter(smooth, size=2*round(base_radius/dx)+1)
    above = height - gaussian_filter(regional_floor, 390. / dx)
    slope = np.degrees(np.arctan(np.hypot(*np.gradient(smooth, dx))))
    n = height.shape[0]
    scores = np.zeros_like(wet)
    scores[2:-2, 2:-2] = True
    land = scores & ~wet
    above300 = (gaussian_filter(above, 180. / dx) > 220.) & land
    massif = above[above300]
    detail = {}
    length, channel, incised, grid_bias, chords = drainage(smooth, level, wet, dx, diagnostics=detail)
    recv = detail["receiver"].ravel()
    foot = (above > 45) & (above < 115) & land
    front = (above > 76) & land
    perimeter = (np.count_nonzero(front[:, :-1] ^ front[:, 1:]) +
                 np.count_nonzero(front[:-1] ^ front[1:])) * dx
    crossing = channel.ravel() & (above.ravel() > 76) & (above.ravel()[recv] <= 76) & foot.ravel()
    order = detail["downstream_first"]
    longest = np.zeros(n*n)
    incoming = np.bincount(recv[incised.ravel()], minlength=n*n)
    strongest = np.arange(len(recv))
    strongest_channel = strongest.copy()
    area = detail["area"].ravel()
    channel_nodes = incised.ravel()
    for i in order[::-1]:
        j = recv[i]
        if i != j:
            longest[j] = max(longest[j], longest[i] + length.ravel()[i])
            if strongest[j] == j or area[strongest[j]] < area[i]:
                strongest[j] = i
            if channel_nodes[i] and (strongest_channel[j] == j or area[strongest_channel[j]] < area[i]):
                strongest_channel[j] = i
    valid = (area > 8e4) & (area < 1.2e7) & incised.ravel() & (longest > dx)
    poly = np.polyfit(np.log(area[valid]), np.log(longest[valid]), 1) if valid.sum() > 12 else [np.nan]
    nodes = np.arange(len(recv))
    via = np.flatnonzero((incoming[recv] >= 2) & channel_nodes & (nodes != strongest_channel[recv]))
    upstream, downstream = via.copy(), recv[via]
    first = downstream.copy()
    for _ in range(round(180/dx)):
        upstream, downstream = strongest[upstream], recv[downstream]
    chord = pos[downstream] - pos[first]
    limb = pos[first] - pos[upstream]
    valid_angles = np.linalg.norm(limb, axis=1) * np.linalg.norm(chord, axis=1)
    cos = np.einsum("ij,ij->i", limb, chord) / np.maximum(valid_angles, 1.)
    angles = np.degrees(np.arccos(np.clip(cos[valid_angles > 0], -1., 1.)))
    lo, hi = np.quantile(massif, [0, 1]) if massif.size else (0., 0.)
    # Use a transverse section at cross-catchment stations, rather than
    # counting a wide lake or an entire flat elevation band as a valley.
    width_by_area = {}
    sections_path, section_arc = resample(line, 3. * dx)
    station_pitch = float(np.median(np.diff(section_arc)))
    valley_axis = gaussian_filter1d(sections_path, 145. / station_pitch, axis=0, mode="nearest")
    tangent = np.gradient(valley_axis, axis=0)
    radius = np.linalg.norm(tangent, axis=1)
    direction = tangent[:, ::-1] * np.array([1, -1]) / np.maximum(radius[:, None], 1)
    span_cells = round(3800 / dx)
    targets = np.arange(-span_cells, span_cells + 1) * dx
    sections = sections_path[:, None, :] + targets[None, :, None] * direction[:, None, :]
    inside = np.all((sections >= 0) & (sections <= (n-1)*dx), axis=-1)
    values = map_coordinates(smooth, np.moveaxis(sections / dx, -1, 0), order=1, mode="nearest")
    reference = map_coordinates(smooth, (sections_path / dx).T, order=1)
    interesting = inside & (values <= reference[:, None] + 15)
    left = np.cumprod(interesting[:, :span_cells+1][:, ::-1], axis=1).sum(axis=1)
    right = np.cumprod(interesting[:, span_cells:], axis=1).sum(axis=1)
    width = (left + right - 1) * dx
    rows = np.arange(len(sections_path))
    closed = ((left <= span_cells) & (right <= span_cells)
              & inside[rows, np.maximum(0, span_cells-left)]
              & inside[rows, np.minimum(2*span_cells, span_cells+right)])
    # Measure the adjacent channel, since a narrow stream can lie between
    # 30 m elevation samples. The window is the same for the teacher and DEM.
    centre = sections[:, span_cells-2:span_cells+3]
    local_area = map_coordinates(detail["area"], np.moveaxis(centre / dx, -1, 0),
                                 order=0, mode="nearest").max(axis=1) / 1e6
    for lower, upper in ((0., 1.), (1., 10.), (10., 40.), (40., 100.), (100., 1000.)):
        use = (local_area >= lower) & (local_area < upper)
        valid = use & closed
        width_by_area[f"{lower:g}–{upper:g}"] = {"count": int(valid.sum()),
            "censored": int((use & ~closed).sum()), "medianM": float(np.median(width[valid])) if valid.any() else None}
    ridge_metrics = ridge_sinuosity(smooth, above300, dx)
    gullies = gully_spacing(height, wet, incised, dx, (slice(2, n-2),)*2, origins=above300, span_m=1600)
    heading = 2 * detail["chord_heading"]
    measured = chords & above300
    support = gaussian_filter(measured.astype(float), 420/dx)
    direction_cos = gaussian_filter(np.where(measured, np.cos(heading), 0.), 420/dx)
    direction_sin = gaussian_filter(np.where(measured, np.sin(heading), 0.), 420/dx)
    supported = measured & (support > .015)
    coherence = np.hypot(direction_cos[supported], direction_sin[supported]) / support[supported]
    return {"under5": float(np.mean(slope[land] < 5)), "over35": float(np.mean(slope[land] > 35)),
            "hypsometricIntegral": float((massif.mean() - lo)/(hi-lo)) if hi > lo else None,
            "massifDrainageDensity": float(length[above300 & incised].sum() / (max(1, above300.sum()) * dx**2) * 1000.),
            "massifAreaKm2": float(above300.sum()*dx**2/1e6),
            "massifBaseRadiusM": base_radius,
            "frontValleysPerKm": float(crossing.sum() / max(1., perimeter/1e3)),
            "ridgeSinuosity": ridge_metrics, "gullySpacing": gullies,
            "hackExponent": float(poly[0]) if np.isfinite(poly[0]) else None,
            "junctionAngleMedian": float(np.median(angles)) if angles.size else None,
            "junctionAngles": len(angles), "gridDirectionShare": float(grid_bias[chords].mean()) if chords.any() else None,
            "gullyDirectionCoherenceP90": float(np.quantile(coherence, .9)) if len(coherence) else None,
            "gullyDirectionSampleCount": int(len(coherence)),
            "valleyWidthsByLocalCatchmentKm2": width_by_area,
            "valleySectionSpacingM": station_pitch,
            "nearestFrontM": float(np.min(proximity[above300.ravel()])) if massif.size else None}


def ridge_sinuosity(smooth, massif, dx):
    inverted = -smooth
    info = {}
    _, _, ridge, _, _ = drainage(inverted, inverted, ~massif, dx, diagnostics=info)
    p = np.column_stack(np.unravel_index(np.arange(smooth.size), smooth.shape)) * dx
    recv = info["receiver"].ravel()
    first = np.flatnonzero(ridge.ravel() & massif.ravel())
    origin = first.copy()
    physical = np.zeros(len(first))
    intact = np.ones(len(first), bool)
    for _ in range(round(420 / dx)):
        target = recv[first]
        intact &= massif.ravel()[target] & (first != target)
        physical += np.linalg.norm(p[first]-p[target], axis=1)
        first = target
    chord = np.linalg.norm(p[first] - p[origin], axis=1)
    valid = intact & (chord > 180.)
    return {"median": float(np.median(physical[valid]/chord[valid])) if valid.any() else None,
            "count": int(valid.sum())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path)
    parser.add_argument("spawn_sample_metadata", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(exist_ok=True, parents=True)
    config = json.loads(args.spawn_sample_metadata.read_text())
    result = {"site": "Spawn comparison references", "siteId": "lakes", "radius": config["radius"],
              "biome": config["biome"], "series": {}, "overviewWidth": (SIZE-1)*DX}
    for key, name, lat, lon, dem, water, zone in REFERENCES:
        dem, water = args.inputs / f"{dem}-dem.tif", args.inputs / f"{water}-jrc.tif"
        crs = f"EPSG:327{zone:02d}"
        x, y = transform("EPSG:4326", crs, [lon], [lat])
        bounds = [x[0] - SIZE*DX/2, y[0] + SIZE*DX/2]
        height = read_local(dem, bounds, crs, Resampling.average)
        occupation = read_local(water, bounds, crs, Resampling.nearest)
        if not np.isfinite(height).all():
            raise ValueError(f"The elevation crop for {key} goes beyond the tile.")
        wet = (occupation >= 32) & (occupation <= 100)
        centre, width, channel = visible_channel(wet, height)
        # The satellite DSM records water surface elevation and contains no
        # bathymetry. A shallow display bed lets the common renderer draw it.
        level = gaussian_filter(np.where(wet, height, 0.), .7) / np.maximum(gaussian_filter(wet.astype(float), .7), .01)
        bed = np.where(wet, np.minimum(height, level-.7), height)
        climate = (np.full_like(height, .76), np.full_like(height, .80), np.full_like(height, .42))
        rec = {"name": name, "lat": lat, "lon": lon, "projection": crs, "sources": {}}
        for source in (dem, water):
            with source.open("rb") as stream:
                rec["sources"][source.name] = file_digest(stream, "sha256").hexdigest()
        rec["render"] = render_asset(args.output, key, bed, level, wet, *climate, DX, width=(SIZE-1)*DX)
        rec["groundPose"] = ground_cameras(height, centre)[0]
        rec["detailFocus"] = rec["groundPose"][2:4]
        centre_stage = map_coordinates(np.where(wet, level, np.nan), (centre / DX).T, order=0, mode="nearest")
        rec["planform"] = planform(centre, width, centre_stage)
        rec["terrain"] = terrain_metrics(height, level, wet, centre)
        np.savez(args.output / f"{key}.npz", height=height, wet=wet, stage=level, centre=centre, width=width)
        result["series"][key] = rec
        print(key, {p: x for p, x in rec["planform"].items() if p != "bends"}, rec["terrain"], flush=True)
    # The render harness uses proto as its camera anchor.
    (args.output / "proto.f32").write_bytes((args.output / "beni.f32").read_bytes())
    result["series"]["proto"] = {"render": result["series"]["beni"]["render"]}
    (args.output / "metrics.json").write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
