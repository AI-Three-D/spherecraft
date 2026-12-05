"""Audit recovered planet controls against sampled heights and coarse water nodes.

The water masks are solver-generated coarse lakes, not the game's authored lake
table. This audit does not establish authored-lake preservation.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("controls", nargs="+")
    parser.add_argument("--resolution", type=int, default=206)
    parser.add_argument("--cut-limit", type=float, default=64.)
    args = parser.parse_args()
    sample = args.root / "planet-sample" / f"planet-{args.resolution}.f32"
    metadata = json.loads(sample.with_suffix(".json").read_text())
    original = np.fromfile(sample, dtype="<f4").reshape(-1, 4)[:, 0]
    initial_water = np.fromfile(args.root / "planet-raw-sills" / "water.u8", dtype="u1")
    if initial_water.size != original.size:
        raise ValueError("Initial water mask does not match the planet sample")
    result = {"sampleSHA256": digest(sample), "seaLevelM": metadata["seaLevel"], "controls": {}}
    for name in args.controls:
        folder = args.root / name
        height_file = folder / "height.f32"
        height = np.fromfile(height_file, dtype="<f4")
        water = np.fromfile(folder / "water.u8", dtype="u1")
        if height.size != original.size or water.size != original.size:
            raise ValueError(f"Grid size mismatch in {folder}")
        change = height - original
        below = change < -.001
        sea = metadata["seaLevel"]
        result["controls"][name] = {
            "heightSHA256": digest(height_file),
            "receiverSHA256": digest(folder / "receiver.i32"),
            "maxCutM": float(max(0., -change.min())),
            "nodesBeyondCutLimit": int((change < -args.cut_limit - .001).sum()),
            "seaBedLowered": int(((original <= sea) & below).sum()),
            "newSeaNodes": int(((original > sea) & (height <= sea)).sum()),
            "initialCoarseLakeNodesLowered": int((np.isin(initial_water, (1, 2)) & below).sum()),
            "finalCoarseLakeNodesLowered": int((np.isin(water, (1, 2)) & below).sum()),
        }
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
