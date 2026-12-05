"""Prepare one simulated terrain and one measured terrain for a visual review."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import binary_dilation, gaussian_filter, label

from compare import EARTH, MEASURED_SITES, lake_spill_check, metric_window, read_dem, render_asset, stats
from run import Terrain


REFERENCES = {
    **MEASURED_SITES,
    "earth-annecy": {"name": "Lake Annecy, France", "lat": 45.835, "lon": 6.216, "crs": "EPSG:32632",
                      "tile": "Copernicus_DSM_COG_10_N45_00_E006_00_DEM", "flatWaterLevelM": 445.5},
    "earth-big-sur": {"name": "Big Sur coast, California", "lat": 36.174, "lon": -121.686, "crs": "EPSG:32610",
                       "tile": "Copernicus_DSM_COG_10_N36_00_W122_00_DEM", "flatWaterLevelM": 0.0},
    "earth-powder": {"name": "Powder River, Montana", "lat": 45.149, "lon": -105.823, "crs": "EPSG:32613",
                      "tile": "Copernicus_DSM_COG_10_N45_00_W106_00_DEM"},
}
MATCH_NOTES = {
    "earth": "Lauterbrunnen supplies the high-mountain relief comparison. Glaciation shaped its main trough.",
    "earth-verdon": "Verdon supplies a fluvial comparison for cliff faces, ribs and side ravines. The game's massif is higher.",
    "earth-annecy": "Annecy supplies a shoreline and escarpment comparison. Glaciation also shaped its basin.",
    "earth-canyonlands": "Canyonlands supplies a comparison for plateau rims and branching side canyons.",
    "earth-badlands": "Sheep Mountain Table supplies a soft-rock comparison for ribbed slopes and open valley floors.",
    "earth-big-sur": "Big Sur supplies a comparison for steep coastal ravines and headlands. Marine erosion and landslides also shape its slopes.",
    "earth-powder": "Powder River supplies a comparison for a migrating channel, point bars and terraces. The SPACE run tests sediment transport.",
}


def at_32(height):
    return gaussian_filter(height.astype(float), .65)[::2, ::2]


def route_agreement(first, second):
    total = first.sum() + second.sum()
    close_precision = (first & binary_dilation(second)).sum() / max(1, first.sum())
    close_recall = (second & binary_dilation(first)).sum() / max(1, second.sum())
    return {
        "exactF1": float(2 * (first & second).sum() / total) if total else None,
        "nearF1": float(2 * close_precision * close_recall / max(1e-15, close_precision + close_recall)) if total else None,
    }


def measured_water(dem, reference):
    water_level = REFERENCES[reference].get("flatWaterLevelM")
    if water_level is None:
        return np.zeros(dem.shape, dtype=bool), dem
    # Keep the DSM's flat, connected water plane and exclude unrelated land
    # at the same elevation.
    labels, _ = label(np.abs(dem - water_level) < .35)
    sizes = np.bincount(labels.ravel())
    sizes[0] = 0
    if sizes.max(initial=0) < 1000:
        raise ValueError("The water plane is missing from this projected crop.")
    wet = labels == np.argmax(sizes)
    return wet, np.where(wet, water_level, dem)


def erosion_audit(author, initial, final, wet, initial_channels, final_channels):
    region = metric_window(final.shape[0], 32, 8192)
    land = ~wet[region]
    off_channel = ~binary_dilation(wet[region] | initial_channels | final_channels, iterations=2)

    def rms(values):
        return float(np.sqrt(np.mean(values**2))) if values.size else None

    def short_band(height):
        return (height - gaussian_filter(height, 1))[region][off_channel]

    def middle_band(height):
        return (gaussian_filter(height, 1) - gaussian_filter(height, 3))[region][land]

    before, after = short_band(initial), short_band(final)
    before_mid, after_mid = middle_band(initial), middle_band(final)
    return {
        "meshStartMAEM": float(np.abs(initial[region] - author[region])[land].mean()),
        "offChannelInitialM": rms(before), "offChannelFinalM": rms(after),
        "offChannelErosionResidualM": rms(after - before),
        "middleInitialM": rms(before_mid), "middleFinalM": rms(after_mid),
        "middleErosionResidualM": rms(after_mid - before_mid),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fine", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("half", type=Path)
    parser.add_argument("reference", choices=REFERENCES)
    parser.add_argument("dem", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--held-out", action="store_true")
    args = parser.parse_args()
    terrain = Terrain(args.fine)
    if terrain.dx != 16 or terrain.base.shape[0] < 1025:
        raise ValueError("The visual review uses a 16 m grid with a minimum 16 km extent.")
    full_meta, half_meta = (json.loads(path.with_suffix(".json").read_text()) for path in (args.candidate, args.half))
    settings = ("model", "years", "k", "slopeExponent", "diffusivity", "settling", "spaceRouting",
                "geology", "channelSourceKm2", "regionalTransport",
                "fineRouting", "incisionWidthM", "incisionSupportM", "hydraulicSpacingM", "processSpacing",
                "layeredRock", "inheritedTextureMaxM", "initialReliefM", "paleoupliftMPerYr",
                "upliftContrastMPerYr", "upliftByRelief", "incisionThreshold", "rockFailureM2PerYr", "stormEpochYears",
                "forcingSeed", "massifGrowthFraction", "fineSpacing", "fineSize", "parentSpacing", "parentSize")
    if any(full_meta.get(key) != half_meta.get(key) for key in settings):
        raise ValueError("The timestep pair has different physical settings.")
    if full_meta["dt"] != 2 * half_meta["dt"] or full_meta["parentDt"] != 2 * half_meta["parentDt"]:
        raise ValueError("The verification run must halve both timesteps.")
    if any(full_meta[key] for key in ("initialReliefM", "inheritedTextureMaxM", "massifGrowthFraction")):
        raise ValueError("The sign-off runs start from the unfiltered terrain.")
    with np.load(args.candidate) as full, np.load(args.half) as half:
        initial, height, fine_step = full["initial"], full["height"], half["height"]
        if not np.array_equal(initial, half["initial"]):
            raise ValueError("The timestep pair starts from different sampled heights.")
    wet, level = terrain.water[::2, ::2], terrain.level[::2, ::2]
    init, final, fine = (at_32(v) for v in (initial, height, fine_step))
    init_stats, init_channels = stats(init, level, wet, 32, spacing_width=12_288)
    final_stats, final_channels = stats(final, level, wet, 32, spacing_width=12_288)
    half_stats, half_channels = stats(fine, level, wet, 32, spacing_width=12_288)
    region = metric_window(height.shape[0], 16, 8192)
    change = np.abs(height[region] - fine_step[region])[~terrain.water[region]]

    source = REFERENCES[args.reference].copy()
    with args.dem.open("rb") as file:
        source["sha256"] = hashlib.file_digest(file, "sha256").hexdigest()
    dem = read_dem(args.dem, source)
    dem_wet, dem_level = measured_water(dem, args.reference)
    measured_stats, _ = stats(dem, dem_level, dem_wet, 32, spacing_width=12_288)
    climate = (terrain.samples[:, :, 6], terrain.samples[:, :, 5], terrain.samples[:, :, 7])
    args.output.mkdir(parents=True, exist_ok=True)
    candidate = {"stats": final_stats, "solve": full_meta}
    candidate["render"] = render_asset(args.output, "proto", height, terrain.level, terrain.water, *climate, 16)
    verification = {"solve": half_meta, "heightMAEM": float(change.mean()), "heightP95M": float(np.percentile(change, 95)),
                    "halfDensity": half_stats["incisedDensityKmPerKm2"], **route_agreement(final_channels, half_channels)}
    if terrain.lake.any():
        candidate["initialLakeSpillCheck"] = lake_spill_check(terrain, initial)
        candidate["lakeSpillCheck"] = lake_spill_check(terrain, height)
        verification["lakeSpillCheck"] = lake_spill_check(terrain, fine_step)
    # The renderer uses the candidate as the site camera and the measured DEM
    # under its own camera. Both use the same hillshade and game materials.
    humidity = .29 if args.reference in ("earth-canyonlands", "earth-powder") else .61
    measured = {"source": source, "stats": measured_stats}
    # Give the renderer a depth below the public DSM water plane solely for
    # shading. The analysis uses the measured surface and the water mask.
    draw_dem = np.where(dem_wet, dem_level - 1, dem)
    measured["render"] = render_asset(
        args.output, args.reference, draw_dem, dem_level, dem_wet, np.clip(.72 - dem / 7000, .17, .8),
        np.full_like(dem, humidity), np.full_like(dem, .5), 32,
    )
    report = {
        "site": terrain.meta["name"], "siteId": terrain.meta["id"], "heldOut": args.held_out,
        "biome": terrain.meta["biome"], "radius": terrain.meta["radius"], "reference": args.reference,
        "comparison": MATCH_NOTES[args.reference], "earth": EARTH,
        "series": {"proto": candidate, args.reference: measured},
        "initial": init_stats,
        "audit": erosion_audit(at_32(terrain.base), init, final, wet, init_channels, final_channels),
        "timestep": verification,
    }
    (args.output / "metrics.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
