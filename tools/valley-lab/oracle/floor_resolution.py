"""Compare the full rock, wall and sediment solve on two matched grids."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter

from compare import drainage, metric_window, render_asset
from floor import settle
from floor_review import ground_pose, read_run
from forcing import Forcing
from run import Terrain
from signoff import route_agreement


def compare(coarse, fine, before, after, before_fill, after_fill):
    ratio = coarse.dx // fine.dx
    if ratio not in (1, 2) or coarse.dx != ratio * fine.dx:
        raise ValueError("Compare the same pitch or halve the grid spacing.")
    crop = metric_window(coarse.base.shape[0], coarse.dx, 4096)
    land = ~(coarse.water | fine.water[::ratio, ::ratio])[crop]

    def aligned(height):
        if ratio == 1:
            return height
        return gaussian_filter(height, .65)[::ratio, ::ratio]

    def errors(a, b):
        delta = abs(a[crop] - aligned(b)[crop])[land]
        return {"maeM": float(delta.mean()), "p95M": float(np.percentile(delta, 95))}

    def routes(height, t):
        return drainage(height, t.level[crop], t.water[crop], coarse.dx)[2]

    first = routes(before_fill[crop], coarse)
    second = routes(aligned(after_fill)[crop], coarse)
    return {
        "unfilteredInput": errors(coarse.base, fine.base),
        "wallAndIncision": errors(before, after),
        "combinedSurface": errors(before_fill, after_fill),
        "sedimentDepth": errors(before_fill - before, after_fill - after),
        "incisedChannelF1": route_agreement(first, second),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first_fine", type=Path)
    parser.add_argument("first_run", type=Path)
    parser.add_argument("second_fine", type=Path)
    parser.add_argument("second_run", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--render", type=Path)
    args = parser.parse_args()
    forcing = Forcing(regional_transport=True)
    a, b = (Terrain(path, forcing=forcing) for path in (args.first_fine, args.second_fine))
    if (a.base.shape[0] - 1) * a.dx != (b.base.shape[0] - 1) * b.dx or any(
        a.meta[key] != b.meta[key] for key in ("id", "lat", "lon", "radius")
    ):
        raise ValueError("The domains must coincide.")
    old, old_meta = read_run(args.first_run)
    new, new_meta = read_run(args.second_run)
    parameters = ("model", "years", "k", "diffusivity", "slopeExponent", "geology", "layeredRock",
                  "regionalTransport", "rockFailureM2PerYr", "forcingSeed", "initialReliefM", "inheritedTextureMaxM",
                  "fineRouting", "incisionWidthM", "incisionSupportM", "hydraulicSpacingM", "processSpacing")
    if any(old_meta.get(key) != new_meta.get(key) for key in parameters):
        raise ValueError("The run parameters differ.")
    before, old_deposit, old_fill = settle(a, old, old_meta["years"])
    after, _, new_fill = settle(b, new, new_meta["years"])
    result = {
        "site": a.meta["name"], "scoredWidthM": 4096,
        "first": {"solve": old_meta, "fill": old_fill},
        "second": {"solve": new_meta, "fill": new_fill},
        **compare(a, b, old, new, before, after),
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    if args.render:
        args.render.mkdir(parents=True, exist_ok=True)
        series = {}
        for key, terrain, height in (("proto", a, before), ("refined", b, after)):
            climate = (terrain.samples[:, :, 6], terrain.samples[:, :, 5], terrain.samples[:, :, 7])
            series[key] = {"render": render_asset(args.render, key, height, terrain.level, terrain.water, *climate, terrain.dx)}
        metrics = {
            "siteId": a.meta["id"], "biome": a.meta["biome"], "radius": a.meta["radius"], "series": series,
            "groundPose": ground_pose(a, before, old_deposit), "comparison": result,
        }
        (args.render / "metrics.json").write_text(json.dumps(metrics, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
