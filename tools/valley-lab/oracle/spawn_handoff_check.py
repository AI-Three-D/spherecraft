"""Shape two independent windows from the same sparse watershed authority."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter

from compare import drainage
from forcing import Forcing
from run import Terrain
from signoff import route_agreement
from spawn_water import aggrade_backwaters
from watershed_teacher import BasinSurface, field_grid, regional_upland


def load_reaches(path):
    source = json.loads(path.read_text())
    fields = ("path", "normal", "stage", "q", "s", "width", "half_water", "depth", "bank",
              "terrace", "grade", "curvature", "floodplainActivity")

    def hydrate(reach):
        return {key: np.asarray(value) if key in fields else value for key, value in reach.items()}

    identity = source.pop("site")
    branches = [hydrate(reach) for reach in source.pop("feeders")]
    return identity, hydrate(source), branches


def window(sample, regional, spill, authority, args):
    identity, profile, branches = authority
    terrain = Terrain(sample, forcing=Forcing(regional_transport=True))
    if any(identity[key] != terrain.meta[key] for key in ("id", "lat", "lon", "radius")):
        raise ValueError("The reaches and independent sample must have the same world projection.")
    if args.radius + 400 > (len(terrain.base)-1) * terrain.dx/2:
        raise ValueError("The finite window does not enclose the requested interior.")
    ground, _ = regional_upland(regional, terrain, terrain.base.astype(float), 1., spill_domain=spill,
                                gradual_shores=True, smoothing_m=args.regional_smoothing_m)
    ground, _ = aggrade_backwaters(terrain, ground, [profile, *branches],
                                  transport_distance=args.sediment_runout, gradual_shores=True,
                                  seed_overbank=args.stage_linked_deposition)
    field = BasinSurface(terrain, ground, profile, 1., branches, gradual_shores=True,
                         point_bars=args.point_bars, soft_trunk_banks=args.soft_trunk_banks,
                         graded_lake_containment=args.graded_lake_containment)
    field.prepare_floodplain(46.)
    axis = np.arange(-args.radius, args.radius + 1., args.pitch)
    height, stage, wet, *_ = field_grid(field, axis, axis)
    channels = drainage(gaussian_filter(height, 48/args.pitch), stage, wet, args.pitch)[2]
    return height, stage, wet, channels


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("sample_a", type=Path)
    cli.add_argument("sample_b", type=Path)
    cli.add_argument("stations", type=Path)
    cli.add_argument("regional", type=Path)
    cli.add_argument("spill_domain", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--radius", type=int, default=4096)
    cli.add_argument("--pitch", type=int, default=16)
    cli.add_argument("--sediment-runout", type=float, default=680.)
    cli.add_argument("--regional-smoothing-m", type=float)
    cli.add_argument("--point-bars", action="store_true")
    cli.add_argument("--soft-trunk-banks", action="store_true")
    cli.add_argument("--graded-lake-containment", action="store_true")
    cli.add_argument("--stage-linked-deposition", action="store_true")
    args = cli.parse_args()
    if args.pitch <= 0 or args.radius <= 0 or args.radius % args.pitch:
        cli.error("Use a positive interior radius aligned to the output pitch.")
    authority = load_reaches(args.stations)
    outputs = [window(sample, args.regional, args.spill_domain, authority, args)
               for sample in (args.sample_a, args.sample_b)]
    (a, wa, wet_a, ca), (b, wb, wet_b, cb) = outputs
    common = wet_a & wet_b
    result = {"sharedSamples": a.size, "heightMAEM": float(abs(a-b).mean()),
              "maxHeightErrorM": float(abs(a-b).max()),
              "sharedWetSamples": int(common.sum()), "wetDifferences": int(np.count_nonzero(wet_a ^ wet_b)),
              "maxSharedStageErrorM": float(abs(wa[common]-wb[common]).max(initial=0)),
              "channelF1": route_agreement(ca, cb)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
