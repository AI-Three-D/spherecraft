"""Compare independent fixed-reach requests on one 32.8 km game sample.

This tests shared canonical solves and water preservation, not the production
planet boundary authority, cube-face transitions, LODs or river hydraulics.
"""
import argparse
import hashlib
import json
from pathlib import Path
from shutil import copy2
import sys
from time import monotonic

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fixed_reach import FixedReachLayout
from fixed_reach_teacher import TeacherTileSolver, TileProcessConfig
from teacher_grid_game import load_game_grid
from general_probe import render


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    source, meta = load_game_grid(args.sample)
    if meta["size"] != 513 or meta["spacing"] != 64 or meta.get("originSouthEastM", [0, 0]) != [0, 0]:
        raise ValueError("This diagnostic expects the centred 32.8 km, 64 m sample")
    layout = FixedReachLayout(tile_cells=64, halo_cells=64, blend_cells=16)
    config = TileProcessConfig()
    source_files = [Path(__file__), Path(__file__).with_name("general_probe.py"),
                    *(Path(__file__).parents[1] / name for name in
                      ("fixed_reach.py", "fixed_reach_teacher.py", "teacher_grid.py", "teacher_grid_game.py",
                       "process_mesh.py", "run.py"))]
    source_folder = args.output / "sources"
    source_folder.mkdir()
    for path in source_files:
        copy2(path, source_folder / path.name)
    results, timings, tiles = {}, {}, {}
    requests = {"first": (np.arange(-48, 49), np.arange(-1, 96)),
                "second": (np.arange(-32, 65), np.arange(15, 112))}
    for name, (rows, cols) in requests.items():
        start = monotonic()
        def completed(key, seconds):
            print(name, "tile", key, "seconds", round(seconds, 2), flush=True)
        field = TeacherTileSolver(source, layout, config, on_complete=completed).field()
        y, x = np.meshgrid(rows, cols, indexing="ij")
        height = field.evaluate(y, x)
        source_y, source_x = y + 256, x + 256
        before = source.base[source_y, source_x]
        water = source.water[source_y, source_x]
        results[name] = height
        timings[name] = monotonic() - start
        tiles[name] = len(field.cache)
        np.savez_compressed(args.output / f"{name}.npz", before=before.astype("<f4"),
                            after=height.astype("<f4"), water_kind=source.water_kind[source_y, source_x])
        render(args.output / f"{name}.png", before, height, water, source.dx)
    common_a, common_b = results["first"][16:, 16:], results["second"][:81, :81]
    difference = np.abs(common_a - common_b)
    rows, cols = requests["first"]
    y, x = np.meshgrid(rows, cols, indexing="ij")
    before = source.base[y + 256, x + 256]
    water = source.water[y + 256, x + 256]
    wet_error = np.abs(results["first"][water] - before[water])
    report = {
        "scope": "shared projection and input; fixed local rims, no shared parent drainage or LOD test",
        "sampleSHA256": sha256(args.sample),
        "sourceSHA256": {path.name: sha256(path) for path in source_files},
        "settings": {**vars(config), **vars(layout)},
        "requestSeconds": timings, "solvedTilesPerRequest": tiles,
        "sharedExtentM": 80 * source.dx,
        "sharedSamples": int(difference.size),
        "sharedHeightMeanDifferenceM": float(difference.mean()),
        "sharedHeightMaxDifferenceM": float(difference.max()),
        "wetSamplesFirst": int(water.sum()),
        "maxWetBedDifferenceM": float(wet_error.max(initial=0.)),
    }
    (args.output / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2), flush=True)


if __name__ == "__main__":
    main()
