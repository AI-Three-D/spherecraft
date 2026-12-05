"""Project the Copernicus reference and measure all terrain with one routing test."""
import argparse
import hashlib
import json
from pathlib import Path

import fastscapelib as fs
import numpy as np
from scipy.ndimage import binary_dilation, gaussian_filter, map_coordinates

from run import Terrain


EARTH = {
    "product": "Copernicus DEM GLO-30 Public, 2021 release",
    "source": "https://registry.opendata.aws/copernicus-dem/",
    "credit": "Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.",
}
MEASURED_SITES = {
    "earth": {"name": "Lauterbrunnen, Swiss Alps", "lat": 46.566, "lon": 7.874, "crs": "EPSG:32632",
              "tile": "Copernicus_DSM_COG_10_N46_00_E007_00_DEM"},
    "earth-verdon": {"name": "Verdon Gorge, France", "lat": 43.768, "lon": 6.371, "crs": "EPSG:32632",
                     "tile": "Copernicus_DSM_COG_10_N43_00_E006_00_DEM"},
    "earth-badlands": {"name": "Sheep Mountain Table, South Dakota", "lat": 43.706, "lon": -102.553,
                       "crs": "EPSG:32613", "tile": "Copernicus_DSM_COG_10_N43_00_W103_00_DEM"},
    "earth-canyonlands": {"name": "Canyonlands National Park, Utah", "lat": 38.430, "lon": -109.811,
                         "crs": "EPSG:32612", "tile": "Copernicus_DSM_COG_10_N38_00_W110_00_DEM"},
}


def read_dem(path, site):
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.transform import from_origin
    from rasterio.warp import reproject, transform

    n, dx = 513, 32
    x, y = transform("EPSG:4326", site["crs"], [site["lon"]], [site["lat"]])
    half = n * dx / 2
    output = np.full((n, n), np.nan, dtype=np.float32)
    with rasterio.open(path) as data:
        reproject(
            rasterio.band(data, 1), output, src_nodata=data.nodata, dst_nodata=np.nan,
            dst_transform=from_origin(x[0] - half, y[0] + half, dx, dx),
            dst_crs=site["crs"], resampling=Resampling.average,
        )
    if not np.isfinite(output).all():
        raise ValueError("The measured DEM does not cover the comparison extent.")
    return output


def metric_window(size, spacing, width):
    radius = round(width / (2 * spacing))
    mid = size // 2
    return np.s_[mid - radius:mid + radius + 1, mid - radius:mid + radius + 1]


def drainage(height, water, wet, dx, *, diagnostics=None):
    grid = fs.RasterGrid(height.shape, [dx, dx], fs.NodeStatus.FIXED_VALUE)
    graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.SingleFlowRouter()])
    graph.update_routes(np.where(wet, water, height))
    area = graph.accumulate(1.)
    impl = graph.impl()
    dest = impl.receivers[:, 0].copy().astype(np.int64)
    length = impl.receivers_distance[:, 0].copy().reshape(height.shape)
    y, x = np.indices(height.shape)
    ty, tx = np.divmod(dest.reshape(height.shape), height.shape[1])
    grade = (height - height[ty, tx]) / np.maximum(length, dx)
    nx, ny = (ty - y) * 64 / np.maximum(length, dx), -(tx - x) * 64 / np.maximum(length, dx)
    side_a = map_coordinates(height, [y + ny, x + nx], order=1)
    side_b = map_coordinates(height, [y - ny, x - nx], order=1)
    depth = np.minimum(side_a, side_b) - height
    channel = (area >= 50_000) & (area < 5_000_000) & (grade >= .01) & ~wet & ~wet[ty, tx]
    incised = channel & (depth >= 3)
    far = dest[dest]
    far = far[far]
    far = far[far]
    row, col = np.divmod(far.reshape(height.shape), height.shape[1])
    dy, dx_cells = row - y, col - x
    angle = np.arctan2(dy, dx_cells) * (4 / np.pi)
    locked = np.abs(angle - np.rint(angle)) <= 5 / 45
    chord = incised & channel[row, col] & (np.hypot(dx_cells, dy) >= 4)
    if diagnostics is not None:
        diagnostics.update(area=area, grade=grade, depth=depth, receiver=dest.reshape(height.shape), to_y=ty, to_x=tx,
                           downstream_first=impl.nodes_indices_bottomup.copy(), chord_heading=angle * np.pi/4)
    return length, channel, incised, locked, chord


def gully_spacing(height, wet, incised, dx, region, *, origins=None, span_m=720):
    """Measure local gully spacing along curved cross-slope transects."""
    gradient_y, gradient_x = np.gradient(gaussian_filter(height, 145 / dx), dx)
    stride = round(320 / dx)
    start, stop = region[0].start + stride // 2, region[0].stop
    yy, xx = np.mgrid[start:stop:stride, start:stop:stride]
    grade = np.hypot(gradient_y[yy, xx], gradient_x[yy, xx])
    use = (grade >= .18) & ~wet[yy, xx]
    if origins is not None:
        use &= origins[yy, xx]
    origin = np.stack((yy[use], xx[use]), axis=0).astype(float)
    if not origin.size:
        return {"medianM": None, "cvMedian": None, "transects": 0}
    margin = 1.5
    side_steps = round(span_m / dx)
    walk = []
    for direction in (-1, 1):
        pos = origin.copy()
        path = []
        for _ in range(side_steps):
            gy = map_coordinates(gradient_y, pos, order=1)
            gx = map_coordinates(gradient_x, pos, order=1)
            norm = np.maximum(np.hypot(gy, gx), 1e-6)
            tangent = np.stack((-gx, gy), axis=0) / norm
            pos = pos + direction * tangent
            path.append(pos)
        walk.append(path)
    tracks = np.stack([*walk[0][::-1], origin, *walk[1]], axis=1)
    inside = np.all((tracks >= margin) & (tracks < height.shape[0] - margin), axis=(0, 1))
    tracks = tracks[:, :, inside]
    if not tracks.shape[2]:
        return {"medianM": None, "cvMedian": None, "transects": 0}
    crosses_water = map_coordinates(wet.astype(float), tracks, order=0).any(axis=0)
    hits = map_coordinates(incised.astype(float), tracks, order=1) >= .30
    intervals, cvs = [], []
    for row in hits[:, ~crosses_water].T:
        changes = np.diff(np.r_[False, row, False].astype(np.int8))
        centers = (np.flatnonzero(changes == 1) + np.flatnonzero(changes == -1) - 1) / 2
        gaps = np.diff(centers) * dx
        if gaps.size >= 3:
            cvs.append(np.std(gaps) / np.mean(gaps))
            intervals.extend(gaps)
    return {"medianM": float(np.median(intervals)) if intervals else None,
            "cvMedian": float(np.median(cvs)) if cvs else None, "transects": len(cvs)}


def stats(height, level, wet, dx, *, spacing_width=8192):
    width = 8192
    region = metric_window(height.shape[0], dx, width)
    land = ~wet[region]
    if not land.any():
        raise ValueError("The scoring window contains no land.")
    area_km = land.sum() * dx**2 * 1e-6
    bands = [gaussian_filter(height, metres / dx) for metres in (32, 96, 256)]
    relief = [np.sqrt(np.mean((a[region][land] - b[region][land])**2)) for a, b in zip([height, *bands], bands)]
    sy, sx = np.gradient(height, dx)
    slope = np.degrees(np.arctan(np.hypot(sx, sy)))[region][land]
    length, channel, incised, locked, chord = drainage(height, level, wet, dx)
    spacing = gully_spacing(height, wet, incised, dx, metric_window(height.shape[0], dx, spacing_width))
    outside_channels = ~binary_dilation(incised | wet, iterations=2)[region]
    roughness = (height - bands[0])[region][outside_channels]
    return {
        "areaKm2": area_km, "reliefM": [float(v) for v in relief],
        "densityKmPerKm2": float(length[region][channel[region]].sum() / 1000 / area_km),
        "incisedDensityKmPerKm2": float(length[region][incised[region]].sum() / 1000 / area_km),
        "nearGridDirectionShare": float(locked[region][chord[region]].mean()) if chord[region].any() else None,
        "gullySpacing": spacing,
        "offChannelShortReliefM": float(np.sqrt(np.mean(roughness**2))) if roughness.size else None,
        "slopeMedianDegrees": float(np.median(slope)),
        "gentleShare": float(np.mean(slope < 5)), "wallShare": float(np.mean(slope > 35)),
        "steepShare": float(np.mean(slope > 45)),
    }, incised[region]


def lake_spill_check(terrain, height):
    grid = fs.RasterGrid(height.shape, [terrain.dx] * 2, fs.NodeStatus.FIXED_VALUE)
    graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.SingleFlowRouter()])
    graph.base_levels = np.flatnonzero(terrain.rim | terrain.ocean)
    filled = graph.update_routes(np.where(terrain.water, terrain.level, height))
    depth = filled[terrain.lake] - terrain.level[terrain.lake]
    ids = terrain.samples[:, :, 4][terrain.lake]
    return {
        "sampledLakes": int(np.unique(ids).size),
        "lakesNeedingOverHalfMetreOfRoutingFill": int(np.unique(ids[depth > .5]).size),
        "maxRoutingFillAboveAuthoredLevelM": float(depth.max()),
    }


def render_asset(output, label, h, level, wet, temp, humidity, province, dx, width=8192):
    render = metric_window(h.shape[0], dx, width)
    h, level, wet, temp, humidity, province = (field[render] for field in (h, level, wet, temp, humidity, province))
    asset = np.stack([h, np.where(wet, level, -1e9), temp, humidity, province], axis=-1).astype("<f4")
    asset.tofile(output / f"{label}.f32")
    return {"size": h.shape[0], "spacing": dx}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("fine", type=Path)
    cli.add_argument("dem", type=Path, help="Lauterbrunnen DEM file, or - for a game-only comparison.")
    cli.add_argument("work", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--verdon", type=Path)
    cli.add_argument("--badlands", type=Path)
    cli.add_argument("--canyonlands", type=Path)
    args = cli.parse_args()
    t = Terrain(args.fine)
    if t.dx != 16:
        raise ValueError("This comparison expects the 16 m pilot grid.")
    args.output.mkdir(parents=True, exist_ok=True)
    report = {"biome": t.meta["biome"], "radius": t.meta["radius"], "site": t.meta["name"], "siteId": t.meta["id"]}
    report["spacing"] = 32
    report["width"] = 8192
    report["series"] = records = {}
    climate = (t.samples[:, :, 6], t.samples[:, :, 5], t.samples[:, :, 7])
    series = {"proto": t.base, "runevision": t.samples[:, :, 1]}
    profile = args.work / "archived-profile.f32"
    if profile.exists():
        series["archived-profile"] = np.memmap(profile, dtype="<f4", mode="r", shape=t.base.shape)
    soil_metrics = {}
    initial_surfaces = {}
    masks = {}
    for path in sorted(args.work.glob("*.npz")):
        with np.load(path) as model:
            series[path.stem] = model["height"]
            if model["soil"].size:
                soil = model["soil"][metric_window(t.base.shape[0], t.dx, 8192)]
                soil_metrics[path.stem] = {"medianM": float(np.median(soil)), "p95M": float(np.percentile(soil, 95)),
                                          "areaShareOverTwoM": float(np.mean(soil > 2))}
            if "initial" in model and model["initial"].size:
                initial_surfaces[path.stem] = model["initial"]
    # Compare the same grid pitch, with mild anti-aliasing before 2:1 decimation.
    take = np.s_[::2, ::2]
    for key, height in series.items():
        model = args.work / f"{key}.json"
        smoothed = gaussian_filter(height.astype(float), .65)[take]
        overview, masks[key] = stats(smoothed, t.level[take], t.water[take], 32)
        record = records[key] = {"stats": overview}
        if model.exists():
            record["solve"] = json.loads(model.read_text())
        if t.lake.any():
            record["lakeSpillCheck"] = lake_spill_check(t, height)
        if key in soil_metrics:
            record["soil"] = soil_metrics[key]
        if key in initial_surfaces:
            initial = gaussian_filter(initial_surfaces[key].astype(float), .65)[take]
            record["initialStats"] = stats(initial, t.level[take], t.water[take], 32)[0]
        record["render"] = render_asset(args.output, key, height, t.level, t.water, *climate, t.dx)
    for key, path in [("earth", args.dem), ("earth-verdon", args.verdon),
                      ("earth-badlands", args.badlands), ("earth-canyonlands", args.canyonlands)]:
        if path is None or path == Path("-"):
            continue
        report["earth"] = EARTH.copy()
        site = MEASURED_SITES[key].copy()
        with path.open("rb") as dem_file:
            site["sha256"] = hashlib.file_digest(dem_file, "sha256").hexdigest()
        dem = read_dem(path, site)
        no_water = np.zeros(dem.shape, dtype=bool)
        record = records[key] = {"source": site, "stats": stats(dem, dem, no_water, 32)[0]}
        # The production material uses synthetic climate for each measured site.
        humidity = {"earth": .62, "earth-verdon": .46, "earth-badlands": .27, "earth-canyonlands": .23}[key]
        record["render"] = render_asset(
            args.output, key, dem, dem, no_water, np.clip(.72 - dem / 7000, .17, .8),
            np.full_like(dem, humidity), np.full_like(dem, .5), 32,
        )
    region = metric_window(t.base.shape[0], t.dx, 8192)
    for left, right, name in [
        ("fastscape", "fastscape-half", "fastscapeTimestep"),
        ("fastscape", "fastscape-wide", "fastscapeDomain"),
        ("fastscape-concentrated", "fastscape-concentrated-half", "concentratedTimestep"),
        ("fastscape-irregular", "fastscape-irregular-half", "irregularTimestep"),
        ("fastscape-irregular", "fastscape-irregular-wide", "irregularDomain"),
        ("space", "space-half", "spaceTimestep"),
    ]:
        if left in series and right in series:
            difference = np.abs(series[left][region] - series[right][region])
            a, b = masks[left], masks[right]
            count = a.sum() + b.sum()
            precision = (a & binary_dilation(b)).sum() / max(1, a.sum())
            recall = (b & binary_dilation(a)).sum() / max(1, b.sum())
            score = 2 * precision * recall / max(1e-15, precision + recall)
            report[name] = {
                "heightMAEM": float(difference.mean()), "heightP95M": float(np.percentile(difference, 95)),
                "incisedF1AtExactly32MGrid": float(2 * (a & b).sum() / count) if count else None,
                "incisedF1WithinOneCell": float(score) if count else None,
            }
    (args.output / "metrics.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
