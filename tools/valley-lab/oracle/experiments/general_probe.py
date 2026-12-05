"""Run one fixed experimental erosion configuration across supplied game sites.

This is a generalisation diagnostic, not a production or training-ready teacher:
windows have local fixed rims and do not yet inherit a shared routing authority.
"""
import argparse
import hashlib
import json
from pathlib import Path
from shutil import copy2
import sys
from time import monotonic

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, minimum_filter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from run import Fastscape, IrregularFastscape
from stochastic_flow import StochasticFlow
from spawn_reference import ridge_sinuosity
from teacher_grid import TeacherGrid
from teacher_grid_game import GameGridConfig,load_game_grid
from world_anchor_inputs import world_field


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def shade(height, dx):
    gy, gx = np.gradient(height, dx)
    norm = np.sqrt(gx * gx + gy * gy + 1.)
    return np.clip((-.45 * gx + .45 * gy + .77) / norm, 0., 1.)


def ridge(height, water, dx):
    smooth = gaussian_filter(height, 48. / dx)
    regional_floor = minimum_filter(smooth, size=2 * round(2400. / dx) + 1)
    above = height - gaussian_filter(regional_floor, 390. / dx)
    land = ~water.copy()
    land[:2] = land[-2:] = False
    land[:, :2] = land[:, -2:] = False
    massif = (gaussian_filter(above, 180. / dx) > 220.) & land
    return ridge_sinuosity(smooth, massif, dx)


def render(path, before, after, water, dx):
    fig, axes = plt.subplots(1, 2, figsize=(11, 5.5), constrained_layout=True)
    extent = [0., (before.shape[1]-1)*dx/1000., (before.shape[0]-1)*dx/1000., 0.]
    overlay = np.zeros((*water.shape, 4), dtype=float)
    overlay[water] = [.08, .48, .55, .85]
    for axis, data, label in zip(axes, (before, after), ("Input", "Eroded")):
        axis.imshow(shade(data, dx), cmap="gray", vmin=0, vmax=1, extent=extent)
        axis.imshow(overlay, extent=extent)
        axis.set_title(label)
        axis.set_xlabel("km")
        axis.set_ylabel("km")
    fig.savefig(path, dpi=120)
    plt.close(fig)


def forcing(terrain, meta, mode):
    """One globally specified control, without per-site normalisation."""
    if mode == "native":
        return terrain
    rows, cols = np.indices(terrain.base.shape, dtype=float)
    origin = meta.get("originSouthEastM", [0., 0.])
    x = (cols - (terrain.base.shape[1] - 1) / 2.) * terrain.dx + origin[1]
    y = (rows - (terrain.base.shape[0] - 1) / 2.) * terrain.dx + origin[0]
    broad = world_field(x, y, meta, 3600., 71007)
    fine = world_field(x, y, meta, 1200., 71031)
    structural = .65 * broad + .35 * fine
    if mode == "rock":
        terrain.erodibility *= np.exp(1.1 * structural)
    elif mode == "rain":
        terrain.rain *= np.exp(1.25 * structural)
    elif mode == "uplift-zones":
        # Piecewise world-anchored uplift is an opt-in terrain-building input.
        # Fade it into existing water without changing the supplied wet beds.
        distance = (distance_transform_edt(~terrain.water, sampling=terrain.dx) if terrain.water.any()
                    else np.full(terrain.base.shape, 480.))
        fade = np.clip(distance / 480., 0., 1.)
        fade = fade * fade * (3. - 2. * fade)
        zones = .20 + .40 * (structural > -.15) + .40 * (structural > .15)
        terrain.uplift += np.where(terrain.active, .00018 * zones * fade, 0.)
    elif mode == "generated":
        # A proposed upstream landform, passed into the solver as its input.
        # It is not yet present in the game or a production parent level.
        distance = (distance_transform_edt(~terrain.water, sampling=terrain.dx) if terrain.water.any()
                    else np.full(terrain.base.shape, 480.))
        fade = np.clip(distance / 480., 0., 1.)
        fade = fade * fade * (3. - 2. * fade)
        added = 180. * np.maximum(structural + .15, 0.) * fade
        added[terrain.water] = 0.
        floor = np.where(np.isfinite(terrain.floor), terrain.floor, np.nan)
        result = TeacherGrid(terrain.base + added, terrain.dx, water_kind=terrain.water_kind,
                             water_level=terrain.level, river_receivers=terrain.river_receivers,
                             lake_receivers=terrain.lake_receivers, dry_floor=floor, runoff=terrain.rain,
                             inflow=terrain.inflow, erodibility=terrain.erodibility, uplift=terrain.uplift,
                             max_cut=terrain.max_cut, max_fill=terrain.max_fill,
                             lake_owner=terrain.lake_owner,lake_owner_namespace=terrain.lake_owner_namespace)
        result.meta = meta
        terrain = result
    else:
        raise ValueError("Unknown forcing mode")
    return terrain


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("samples", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--mesh", choices=("raster", "jittered", "blue-noise", "projection-jittered", "stochastic"), default="raster")
    parser.add_argument("--forcing", choices=("native", "rock", "rain", "generated", "uplift-zones"), default="native")
    parser.add_argument("--years", type=int, default=100_000)
    parser.add_argument("--step", type=int, default=500)
    parser.add_argument("--max-cut-m",type=float,default=None)
    parser.add_argument("--max-fill-m",type=float,default=None)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    # One frozen process setting for every input, not tuned per site.
    years, step, incision, diffusivity, slope_exponent = args.years, args.step, 1.45e-6, .005, 7.
    if years <= 0 or step <= 0 or years % step:
        raise ValueError("years must be a positive whole number of steps")
    sources = (Path(__file__), Path(__file__).parents[1] / "teacher_grid.py",
               Path(__file__).parents[1] / "teacher_grid_game.py", Path(__file__).parents[1] / "run.py",
               Path(__file__).parents[1] / "process_mesh.py", Path(__file__).parents[1] / "stochastic_flow.py",
               Path(__file__).with_name("world_anchor_inputs.py"))
    report = {"scope": "independent fixed-rim experiment; no shared parent authority or river generation",
              "settings": {"mesh": args.mesh, "forcing": args.forcing, "years": years, "stepYears": step, "incision": incision,
                           "diffusivity": diffusivity, "routingExponent": slope_exponent,
                           "maxCutM":args.max_cut_m,"maxFillM":args.max_fill_m},
              "sourceSHA256": {path.name: sha256(path) for path in sources}, "sites": {}}
    source_folder = args.output / "sources"
    source_folder.mkdir()
    for path in sources:
        copy2(path, source_folder / path.name)
    for path in sorted(args.samples.glob("*.f32")):
        start = monotonic()
        terrain, meta = load_game_grid(path,GameGridConfig(max_cut_m=args.max_cut_m,max_fill_m=args.max_fill_m))
        parent = terrain.base
        terrain = forcing(terrain, meta, args.forcing)
        if args.mesh == "raster":
            process = Fastscape(terrain, incision, diffusivity, slope_exponent)
        elif args.mesh == "stochastic":
            process = StochasticFlow(terrain, incision, diffusivity)
        else:
            process = IrregularFastscape(terrain, incision, diffusivity, slope_exponent,
                                         mesh_sampling=args.mesh)
        for _ in range(years // step):
            if args.mesh == "stochastic":
                process.advance(step)
            else:
                process.advance(step, terrain.rain)
        height = process.height if args.mesh in ("raster", "stochastic") else process.raster_surface()
        result = terrain.finish(height)
        elapsed = monotonic() - start
        difference = result.height - parent
        lowpass = gaussian_filter(difference, 2000. / terrain.dx)
        land = ~terrain.water
        record = {"sampleSHA256": sha256(path), "seconds": elapsed,
                  "size": meta["size"], "spacingM": terrain.dx,
                  "lakeSamples": int(terrain.lake.sum()), "oceanSamples": int(terrain.ocean.sum()),
                  "riverSamples": int(terrain.river.sum()),
                  "preexistingLowBankSamples": int(result.preexisting_bank_conflicts.sum()),
                  "waterBedChangedSamples": int(np.count_nonzero(result.height[terrain.water] != terrain.base[terrain.water])),
                  "waterKindChangedSamples": int(np.count_nonzero(result.water_kind != terrain.water_kind)),
                  "maxAllowedChangeM":terrain.max_change_m,
                  "maxObservedChangeFromProcessInputM":float(np.max(np.abs(result.height-terrain.base))),
                  "lowpassDifferenceP95M": float(np.quantile(np.abs(lowpass[land]), .95)) if land.any() else None,
                  "ridgeBefore": ridge(terrain.base, terrain.water, terrain.dx),
                  "ridgeAfter": ridge(result.height, terrain.water, terrain.dx)}
        report["sites"][path.stem] = record
        np.savez_compressed(args.output / f"{path.stem}.npz", before=terrain.base.astype("<f4"),
                            parent=parent.astype("<f4"), after=result.height.astype("<f4"), water_kind=result.water_kind,
                            water_level=result.water_level.astype("<f4"))
        render(args.output / f"{path.stem}.png", terrain.base, result.height, terrain.water, terrain.dx)
        print(path.stem, json.dumps(record), flush=True)
    if not report["sites"]:
        raise ValueError("No input samples were found")
    (args.output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
