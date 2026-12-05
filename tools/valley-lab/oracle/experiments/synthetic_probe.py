"""Exercise one provisional erosion process on varied non-game heightfields.

No water is inferred: the explicit-water scenario supplies its own connected
lake and river. Local fixed rims mean this is not a production boundary test.
"""
import argparse
import json
from pathlib import Path
import sys
from time import monotonic

import numpy as np
from scipy.ndimage import gaussian_filter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from run import IrregularFastscape
from teacher_grid import LAKE, OCEAN, RIVER, TeacherGrid
from general_probe import render, sha256


def scenarios(size=129, dx=64.):
    yy, xx = np.indices((size, size), dtype=float)
    x = (xx - (size - 1) / 2.) * dx
    y = (yy - (size - 1) / 2.) * dx
    r = np.hypot(x, y)
    noise = gaussian_filter(np.random.default_rng(7812).normal(size=(size, size)), 5.)
    noise /= np.std(noise)
    yield "flat_dry", np.full((size, size), -30.), {"runoff": 0.}
    yield "closed_basin", 150. * (r / 4096.)**2 + 10. * noise, {"runoff": 1.}
    yield "isolated_crater", 400. + 350. * np.exp(-((r - 1600.) / 450.)**2) + 12. * noise, {"runoff": .5}
    yield "folded_ridges", 450. + 210. * np.sin(x / 900. + .4 * np.sin(y / 1500.)) + 25. * noise, {"runoff": 1.}
    island = 650. * np.exp(-(r / 2200.)**2) - 80. + 10. * noise
    kind = np.zeros((size, size), dtype=np.uint8)
    kind[island <= 0.] = OCEAN
    level = np.where(kind == OCEAN, 0., np.nan)
    yield "coastal_island", island, {"water_kind": kind, "water_level": level, "runoff": .8}

    height = 110. + .05 * xx + 15. * np.exp(-((yy - 45.) / 25.)**2)
    lake = ((xx - 7.) / 6.)**2 + ((yy - 64.) / 5.)**2 <= 1.
    river = (yy == 64) & (xx >= 14)
    kind = np.zeros((size, size), dtype=np.uint8)
    kind[lake] = LAKE
    kind[river] = RIVER
    levels = np.full((size, size), np.nan)
    levels[lake] = 100.
    levels[river] = 100. + .05 * (xx[river] - 13.)
    height[lake] = 98.
    height[river] = levels[river] - 1.
    receivers = np.full((size, size), -1, dtype=np.int64)
    receivers[64, 14:] = 64 * size + np.arange(13, size - 1)
    yield "supplied_lake_and_river", height, {
        "water_kind": kind, "water_level": levels, "river_receivers": receivers, "runoff": 1.}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", type=Path)
    args = cli.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    sources = (Path(__file__), Path(__file__).parents[1] / "teacher_grid.py",
               Path(__file__).parents[1] / "run.py", Path(__file__).parents[1] / "process_mesh.py")
    report = {"scope": "synthetic inputs; fixed local rims, no parent boundary or automatic water generation",
              "sourceSHA256": {path.name: sha256(path) for path in sources}, "scenarios": {}}
    for name, height, inputs in scenarios():
        start = monotonic()
        grid = TeacherGrid(height, 64., **inputs)
        grid.meta = {"lat": 18., "lon": 12., "radius": 131072., "originSouthEastM": [0, 0]}
        process = IrregularFastscape(grid, 1.45e-6, .005, 7., mesh_sampling="projection-jittered")
        for _ in range(200):
            process.advance(500, grid.rain)
        result = grid.finish(process.raster_surface())
        delta = gaussian_filter(result.height - grid.base, 2000. / grid.dx)
        land = ~grid.water
        report["scenarios"][name] = {
            "seconds": monotonic() - start,
            "wetSamples": int(grid.water.sum()),
            "preexistingLowBankSamples": int(result.preexisting_bank_conflicts.sum()),
            "waterKindChangedSamples": int(np.count_nonzero(result.water_kind != grid.water_kind)),
            "waterBedChangedSamples": int(np.count_nonzero(result.height[grid.water] != grid.base[grid.water])),
            "lowpassDifferenceP95M": float(np.quantile(np.abs(delta[land]), .95)),
        }
        np.savez_compressed(args.output / f"{name}.npz", before=grid.base.astype("<f4"),
                            after=result.height.astype("<f4"), water_kind=result.water_kind,
                            water_level=result.water_level.astype("<f4"), river_receivers=result.river_receivers)
        render(args.output / f"{name}.png", grid.base, result.height, grid.water, grid.dx)
        print(name, report["scenarios"][name], flush=True)
    (args.output / "report.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
