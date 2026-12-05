"""Compare forcing inputs on two shifted windows; this is not a terrain solve.

Both windows must use the same gnomonic projection and grid pitch. The test is
an input-level diagnostic only: a shared forcing field cannot guarantee that two
independent regional drainage histories agree.
"""
import argparse
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from forcing import field


def world_field(x, y, metadata, spacing, seed):
    lat, lon = np.deg2rad([metadata["lat"], metadata["lon"]])
    center = np.array([np.cos(lat) * np.cos(lon), np.sin(lat), np.cos(lat) * np.sin(lon)])
    east = np.array([-np.sin(lon), 0, np.cos(lon)])
    south = np.array([np.sin(lat) * np.cos(lon), -np.cos(lat), np.sin(lat) * np.sin(lon)])
    radius = metadata["radius"]
    x, y = np.broadcast_arrays(x, y)
    direction = center[:, None, None] + east[:, None, None] * (x / radius) + south[:, None, None] * (y / radius)
    direction /= np.linalg.norm(direction, axis=0)
    p = direction * (radius / spacing)
    lattice = np.floor(p).astype(np.int64)
    fraction = p - lattice
    fraction = fraction * fraction * (3. - 2. * fraction)
    output = np.zeros_like(x)
    for a in range(2):
        for b in range(2):
            for c in range(2):
                ix, iy, iz = ((lattice[k] + offset).astype(np.uint32)
                              for k, offset in enumerate((a, b, c)))
                h = ix * np.uint32(0x9E3779B1) ^ iy * np.uint32(0x85EBCA77) ^ iz * np.uint32(0xC2B2AE3D) ^ np.uint32(seed)
                h ^= h >> 16
                h *= np.uint32(0x7FEB352D)
                h ^= h >> 15
                h *= np.uint32(0x846CA68B)
                h ^= h >> 16
                weight = ((fraction[0] if a else 1 - fraction[0]) *
                          (fraction[1] if b else 1 - fraction[1]) *
                          (fraction[2] if c else 1 - fraction[2]))
                output += weight * (h.astype(float) * (2. / 2**32) - 1.)
    return output


def load(path):
    meta = json.loads(path.with_suffix(".json").read_text())
    n = meta["size"]
    return meta, np.memmap(path, dtype="<f4", mode="r", shape=(n, n, 13))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first", type=Path)
    parser.add_argument("second", type=Path)
    args = parser.parse_args()
    a, data_a = load(args.first)
    b, data_b = load(args.second)
    if any(a[k] != b[k] for k in ("id", "lat", "lon", "radius", "spacing", "size")):
        raise ValueError("The windows must use the same site, projection, size and pitch")
    pitch, n = a["spacing"], a["size"]
    origin_a = np.array(a.get("originSouthEastM", [0, 0]))
    origin_b = np.array(b.get("originSouthEastM", [0, 0]))
    shift = (origin_b - origin_a) / pitch
    if np.any(shift != np.round(shift)):
        raise ValueError("The windows do not share a sample lattice")
    shift_y, shift_x = shift.astype(int)
    side = round(4096 / pitch) + 1
    # Centre the measured square inside the actual overlap.
    lo_y, hi_y = max(0, shift_y), min(n, n + shift_y)
    lo_x, hi_x = max(0, shift_x), min(n, n + shift_x)
    if min(hi_y - lo_y, hi_x - lo_x) < side:
        raise ValueError("The overlap is smaller than 4 km")
    ya, xa = (lo_y + hi_y - side) // 2, (lo_x + hi_x - side) // 2
    yb, xb = ya - shift_y, xa - shift_x
    axis_y = (np.arange(side) + ya - (n - 1) / 2) * pitch
    axis_x = (np.arange(side) + xa - (n - 1) / 2) * pitch
    local_a = np.meshgrid(axis_x, axis_y)
    local_b = [local_a[0] - (origin_b[1] - origin_a[1]), local_a[1] - (origin_b[0] - origin_a[0])]
    world = [local_a[0] + origin_a[1], local_a[1] + origin_a[0]]
    patches = (data_a[ya:ya + side, xa:xa + side], data_b[yb:yb + side, xb:xb + side])
    checks = {
        "old_centred_geology": (field(*local_a, 4900, 71007), field(*local_b, 4900, 71007)),
        "world_xyz_geology": (world_field(*world, a, 4900, 71007),
                               world_field(local_b[0] + origin_b[1], local_b[1] + origin_b[0], b, 4900, 71007)),
        "game_province": (patches[0][..., 7], patches[1][..., 7]),
        "game_lithology": (patches[0][..., 11], patches[1][..., 11]),
        "game_convergence": (patches[0][..., 8], patches[1][..., 8]),
        "game_base_height_m": (patches[0][..., 0], patches[1][..., 0]),
    }
    result = {"site": a["id"], "centreOffsetSouthEastM": (origin_b - origin_a).tolist(),
              "sharedExtentM": (side - 1) * pitch, "samplesPerSide": side,
              "scope": "inputs only; independently evolved heights were not tested", "checks": {}}
    for name, (left, right) in checks.items():
        difference = np.abs(left.astype(float) - right.astype(float))
        result["checks"][name] = {"maxAbsDifference": float(difference.max()),
                                  "meanAbsDifference": float(difference.mean()),
                                  "firstRange": [float(left.min()), float(left.max())]}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
