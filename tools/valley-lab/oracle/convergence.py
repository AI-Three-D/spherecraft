"""Compare independent erosion solves on the same domain, without floor shaping."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates

from compare import drainage, metric_window, render_asset
from floor_review import read_run
from run import Terrain
from signoff import route_agreement


def route_diagnostics(first, second, a, b, masks, routing):
    coarse_mask, refined_mask = masks
    left, right = routing
    lost, gained = coarse_mask & ~refined_mask, refined_mask & ~coarse_mask
    changed = lost | gained
    score = {"changedCells": int(changed.sum()), "differentDownstreamCell": int((changed & (left["receiver"] != right["receiver"])).sum())}
    fields = {"areaGate": ("area", 50_000, 5_000_000), "gradeGate": ("grade", .01, np.inf),
              "depthGate": ("depth", 3., np.inf)}
    for name, (field, minimum, maximum) in fields.items():
        valid_left = (left[field] >= minimum) & (left[field] < maximum)
        valid_right = (right[field] >= minimum) & (right[field] < maximum)
        score[name] = int(((lost & ~valid_right) | (gained & ~valid_left)).sum())

    # Compare the actual transverse bottoms on the native grids without
    # requiring either cell to pass a contributing-area threshold.
    y, x = np.nonzero(coarse_mask)
    if y.size:
        dy = left["to_y"][y, x] - y
        dx = left["to_x"][y, x] - x
        norm = np.hypot(dy, dx)
        offsets = np.arange(-48., 48.1, 2.)[:, None]
        points = np.array([y + offsets * dx / norm / a.dx, x - offsets * dy / norm / a.dx])
        z1 = map_coordinates(first, points, order=1, mode="nearest")
        z2 = map_coordinates(second, points * (a.dx / b.dx), order=1, mode="nearest")
        shift = np.abs(offsets[np.argmin(z1, axis=0), 0] - offsets[np.argmin(z2, axis=0), 0])
        score["crossSectionCount"] = int(y.size)
        score["bottomShiftM"] = [float(v) for v in np.percentile(shift, [50, 95])]
    return score


def evaluate(a, b, first, second, width=4096):
    size = a.base.shape[0]
    dx = a.dx
    ratio = int(round(dx / b.dx))
    if ratio not in (1, 2) or dx != ratio * b.dx or (size - 1) * ratio != b.base.shape[0] - 1:
        raise ValueError("Use matched domains and equal or halved spacing.")
    if any(a.meta[key] != b.meta[key] for key in ("id", "lon", "lat", "radius")):
        raise ValueError("The samples must share a world projection.")
    crop = metric_window(size, dx, width)
    land = ~(a.water | b.water[::ratio, ::ratio])[crop]
    massif = (a.base[crop] > 320) & land

    def aligned(height):
        return height if ratio == 1 else gaussian_filter(height, .65)[::ratio, ::ratio]

    def error(x, y):
        dz = abs(x[crop] - y[crop])[land]
        return {"maeM": float(np.mean(dz)), "p95M": float(np.percentile(dz, 95))}

    def network(height, diagnostics):
        length, _, incised, _, _ = drainage(height, a.level, a.water, dx, diagnostics=diagnostics)
        mask = np.zeros_like(incised)
        mask[crop] = incised[crop] & land
        density = length[mask].sum() / 1000 / (land.sum() * dx**2 / 1e6)
        return mask, float(density)

    second_base = aligned(b.base)
    second_height = aligned(second)
    left, right = {}, {}
    mask_a, density_a = network(first, left)
    mask_b, density_b = network(second_height, right)
    # Keep the earlier crop-boundary classifier for direct comparisons with the floor study.
    crop_a, crop_b = (drainage(h[crop], a.level[crop], a.water[crop], dx)[2] for h in (first, second_height))
    cut = [(base[crop] - height[crop])[massif] for base, height in ((a.base, first), (second_base, second_height))]
    return {
        "scoredWidthM": width,
        "input": error(a.base, second_base),
        "surface": error(first, second_height),
        "incisedChannelF1": route_agreement(mask_a, mask_b),
        "routeDiagnostics": route_diagnostics(first, second, a, b, (mask_a, mask_b), (left, right)),
        "cropBoundaryChannelF1": route_agreement(crop_a, crop_b),
        "incisedDensityKmPerKm2": [density_a, density_b],
        "meanNetIncisionAbove320M": [float(values.mean()) if values.size else None for values in cut],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first_sample", type=Path)
    parser.add_argument("first_solve", type=Path)
    parser.add_argument("second_sample", type=Path)
    parser.add_argument("second_solve", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--render", type=Path)
    parser.add_argument("--width", type=int, default=4096, help="Centred interior width in metres.")
    args = parser.parse_args()
    a, b = (Terrain(path) for path in (args.first_sample, args.second_sample))
    first, ma = read_run(args.first_solve)
    second, mb = read_run(args.second_solve)
    settings = ("model", "years", "parentSpacing", "parentSize", "geology", "layeredRock", "forcingSeed",
                "regionalTransport", "rockFailureM2PerYr", "k", "diffusivity", "slopeExponent",
                "fineRouting", "incisionWidthM", "incisionSupportM", "hydraulicSpacingM", "processSpacing", "matchHydraulicCut",
                "initialReliefM", "inheritedTextureMaxM", "channelSourceKm2", "kind", "rebound",
                "lateralFailure", "routing", "meshSampling", "lateralErodibility", "migratingUplift",
                "headwaterThresholdRangeM3PerYear", "strikeSlipM", "faultPulses", "orographicStrength",
                "windDegrees", "incisionSlopeExponent", "debrisFlows", "strataMotion", "directionalRock", "parentFilterM",
                "buriedReliefFraction")
    defaults = {"matchHydraulicCut": False, "meshSampling": "jittered", "lateralErodibility": 0.,
                "migratingUplift": False, "strikeSlipM": 0., "faultPulses": 0, "orographicStrength": 0.,
                "windDegrees": 0., "incisionSlopeExponent": 1., "debrisFlows": False, "directionalRock": 0.,
                "parentFilterM": 0., "buriedReliefFraction": 0.}

    def setting(run, name):
        if run.get("kind") == "growth-thrust":
            if name == "layeredRock":
                return run.get(name, True)
            if name == "headwaterThresholdRangeM3PerYear":
                return run.get(name, [32_000., 32_000.])
        return run.get(name, defaults.get(name))

    if any(setting(ma, name) != setting(mb, name) for name in settings):
        raise ValueError("Compare the same physical settings.")
    if a.dx != b.dx and any(ma[name] != mb[name] for name in ("dt", "parentDt")):
        raise ValueError("A spacing check must use the same timesteps.")
    if args.width < a.dx * 4 or args.width > (len(a.base) - 1) * a.dx:
        parser.error("The scored width must fit the sampled domain.")
    result = {"first": ma, "second": mb, **evaluate(a, b, first, second, args.width)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    if args.render:
        args.render.mkdir(parents=True, exist_ok=True)
        series = {}
        for key, t, height in (("proto", a, first), ("refined", b, second)):
            climate = (t.samples[:, :, 6], t.samples[:, :, 5], t.samples[:, :, 7])
            series[key] = {"render": render_asset(args.render, key, height, t.level, t.water, *climate, t.dx)}
        metadata = {"series": series, "comparison": result, "siteId": a.meta["id"],
                    "biome": a.meta["biome"], "radius": a.meta["radius"]}
        (args.render / "metrics.json").write_text(json.dumps(metadata, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
