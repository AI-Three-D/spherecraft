"""Compare independently evolved, lattice-aligned windows in their 4 km overlap."""
import argparse
import json
from pathlib import Path

import numpy as np


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("samples", type=Path)
    cli.add_argument("result", type=Path)
    args = cli.parse_args()
    first, second = (json.loads((args.samples / f"{name}.json").read_text())
                     for name in ("center", "east"))
    if any(first[k] != second[k] for k in ("id", "lat", "lon", "radius", "spacing", "size")):
        raise ValueError("Samples do not use the same projection and lattice")
    pitch, n = first["spacing"], first["size"]
    origin_a = np.array(first.get("originSouthEastM", [0, 0]))
    origin_b = np.array(second.get("originSouthEastM", [0, 0]))
    shift = (origin_b - origin_a) / pitch
    if np.any(shift != np.round(shift)):
        raise ValueError("The sample grids are not aligned")
    sy, sx = shift.astype(int)
    lo_y, hi_y = max(0, sy), min(n, n + sy)
    lo_x, hi_x = max(0, sx), min(n, n + sx)
    side = round(4096 / pitch) + 1
    if min(hi_y - lo_y, hi_x - lo_x) < side:
        raise ValueError("The shared area is too small")
    ya, xa = (lo_y + hi_y - side) // 2, (lo_x + hi_x - side) // 2
    yb, xb = ya - sy, xa - sx
    slices = (np.s_[ya:ya+side, xa:xa+side], np.s_[yb:yb+side, xb:xb+side])
    with np.load(args.result / "center.npz") as a, np.load(args.result / "east.npz") as b:
        a0, b0 = a["before"][slices[0]], b["before"][slices[1]]
        a1, b1 = a["after"][slices[0]], b["after"][slices[1]]
        wa, wb = a["water_kind"][slices[0]], b["water_kind"][slices[1]]
        la, lb = a["water_level"][slices[0]], b["water_level"][slices[1]]
        def errors(left, right):
            d = np.abs(left.astype(float) - right.astype(float))
            return {"meanM": float(d.mean()), "p95M": float(np.quantile(d, .95)), "maxM": float(d.max())}
        common_wet = (wa != 0) & (wb != 0)
        result = {"sharedExtentM": (side - 1) * pitch, "samples": side * side,
                  "centreOffsetSouthEastM": (origin_b-origin_a).tolist(),
                  "input": errors(a0, b0), "evolved": errors(a1, b1),
                  "waterKindMismatches": int(np.count_nonzero(wa != wb)),
                  "sharedWetSamples": int(common_wet.sum()),
                  "maxSharedStageDifferenceM": float(np.max(np.abs(la[common_wet] - lb[common_wet]), initial=0)),
                  "scope": "independent fixed-rim solves; shared parent inflow and stages are not supplied"}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
