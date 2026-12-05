"""Prepare matched render assets for the valley-floor experiment."""
import argparse
import json
from pathlib import Path
import time

import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates

from bank_retreat import retreat
from compare import metric_window, render_asset
from floor import along_channel, drainage, preview_water, settle
from forcing import Forcing
from run import Terrain


def read_run(path):
    with np.load(path) as result:
        surface = result["height"].astype(float)
    return surface, json.loads(path.with_suffix(".json").read_text())


def deposit_center(terrain, deposit):
    crop = metric_window(deposit.shape[0], terrain.dx, 4800)
    concentration = np.zeros_like(deposit)
    concentration[crop] = gaussian_filter(deposit, 100 / terrain.dx)[crop]
    if not concentration.any():
        return None
    return int(np.argmax(concentration))


def ground_pose(terrain, surface, deposit):
    centre = deposit_center(terrain, deposit)
    if centre is None:
        return None
    filled, area, receiver, _ = drainage(terrain, surface)
    _, downstream = along_channel(filled, receiver, terrain.dx)
    n = surface.shape[0]
    y, x = divmod(centre, n)
    oy, ox = divmod(downstream[centre], n)
    if area[centre] < 1e5:
        in_window = np.zeros(surface.shape, dtype=bool)
        # Keep the look point over the deposit. Find a nearby thalweg to orient
        # the camera along the valley instead of facing into the nearest wall.
        radius = round(320 / terrain.dx)
        in_window[max(0, y-radius):y+radius+1, max(0, x-radius):x+radius+1] = True
        in_window &= ~terrain.water
        if in_window.any():
            trunk = np.argmax(np.where(in_window.ravel(), area, 0.))
            y, x = divmod(int(trunk), n)
            oy, ox = divmod(downstream[trunk], n)
    yaw = np.arctan2(ox - x, oy - y)
    focus = np.array([x - n // 2, y - n // 2]) * terrain.dx
    facing = np.array([np.sin(yaw), np.cos(yaw)])
    clearance = 3800 - np.sign(facing) * focus
    reach = min(1750, np.min(clearance / np.maximum(abs(facing), 1e-4)))
    return [float(yaw), float(reach), float(focus[0]), float(focus[1])]


def plot_section(path, terrain, before, after, deposit, pose):
    from matplotlib.backends.backend_agg import FigureCanvasAgg
    from matplotlib.figure import Figure

    yaw = pose[0]
    pitch = terrain.dx
    offset = (before.shape[0] - 1) / 2
    y_peak, x_peak = divmod(deposit_center(terrain, deposit), before.shape[0])
    x, z = (x_peak - offset) * pitch, (y_peak - offset) * pitch
    distance = np.linspace(-640, 640, 161)
    x_section = x + np.cos(yaw) * distance
    z_section = z - np.sin(yaw) * distance
    positions = np.array([z_section, x_section]) / pitch + offset
    old, new = (map_coordinates(height, positions, order=1) for height in (before, after))
    focus = np.s_[max(0, int(offset + (z - 725) / pitch)):int(offset + (z + 725) / pitch),
                  max(0, int(offset + (x - 725) / pitch)):int(offset + (x + 725) / pitch)]
    fig = Figure(figsize=(9.8, 3.25), layout="constrained", dpi=120)
    FigureCanvasAgg(fig)
    left, right = fig.subplots(1, 2, gridspec_kw={"width_ratios": [2.15, 1.]})
    left.plot(distance, old, color="#616b6e", label="Before deposition")
    left.plot(distance, new, color="#08665f", label="After deposition")
    left.fill_between(distance, old, new, color="#87be97", alpha=.55)
    left.set(xlabel="Cross-valley distance (m)", ylabel="Elevation (m)")
    left.legend(loc="best", frameon=False)
    y0, y1 = focus[0].start, min(before.shape[0], focus[0].stop)
    x0, x1 = focus[1].start, min(before.shape[0], focus[1].stop)
    extent = [(x0 - offset) * pitch, (x1 - offset) * pitch, (y1 - offset) * pitch, (y0 - offset) * pitch]
    field = right.imshow(deposit[focus], vmin=0, extent=extent, interpolation="nearest", cmap="YlGnBu")
    right.plot(x_section, z_section, linewidth=1.5, color="#a83152")
    right.set(xlim=(extent[0], extent[1]), ylim=(extent[2], extent[3]), xticks=[], yticks=[], title="Sediment depth")
    fig.colorbar(field, ax=right, label="m")
    fig.savefig(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fine", type=Path)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--critical", type=Path)
    parser.add_argument("--bank-retreat-years", type=int, default=0)
    args = parser.parse_args()
    t = Terrain(args.fine, forcing=Forcing(regional_transport=True))
    initial, initial_meta = read_run(args.baseline)
    shaped, shaped_meta = read_run(args.critical) if args.critical else (initial, initial_meta)
    args.output.mkdir(parents=True, exist_ok=True)
    climate = (t.samples[:, :, 6], t.samples[:, :, 5], t.samples[:, :, 7])
    series = {}

    def record(key, title, height, wet=t.water, level=t.level, stats=None):
        series[key] = {"title": title, "render": render_asset(args.output, key, height, level, wet, *climate, t.dx)}
        if stats is not None:
            series[key]["fill"] = stats

    def fill(height, years, **options):
        start = time.monotonic()
        surface, deposit, stats = settle(t, height, years, **options)
        stats["fillSeconds"] = time.monotonic() - start
        return surface, deposit, stats

    capped, deposit, stats = fill(shaped, shaped_meta["years"])
    record("proto", "Prior erosion", initial)
    if args.critical:
        record("critical", "Mapped rock and slope failure", shaped)
        contrast, _, isolated = fill(initial, initial_meta["years"])
        record("fill-only", "Bank-limited fill on prior erosion", contrast, stats=isolated)
    uncapped, _, uncapped_stats = fill(initial, initial_meta["years"], uncapped_stage=True)
    record("uncapped", "Uncapped fill", uncapped, stats=uncapped_stats)
    record("filled", "Bank-limited fill" if not args.critical else "Mapped slopes and bank-limited fill", capped, stats=stats)
    if args.bank_retreat_years > 0:
        start = time.monotonic()
        widened = retreat(t, shaped, args.bank_retreat_years)
        lateral, _, lateral_stats = fill(widened, shaped_meta["years"])
        lateral_stats["bankRetreatYears"] = args.bank_retreat_years
        lateral_stats["bankRetreatSeconds"] = time.monotonic() - start - lateral_stats["fillSeconds"]
        lateral_stats["bankMaterialRemovedM3"] = float(np.maximum(shaped - widened, 0).sum() * t.dx**2)
        record("lateral", "Outer-bank retreat and fill", lateral, stats=lateral_stats)
    wet, level = preview_water(t, capped)
    record("water", "Shallow stage preview", capped, wet, level, stats)
    pose = ground_pose(t, capped, deposit)
    if pose is not None:
        plot_section(args.output / "section.png", t, shaped, capped, deposit, pose)
    result = {
        "site": t.meta["name"], "siteId": t.meta["id"], "biome": t.meta["biome"], "radius": t.meta["radius"],
        "groundPose": pose, "massifView": t.meta["id"] == "lakes",
        "section": "section.png" if pose is not None else None, "series": series, "comparison": {
            "baseline": initial_meta, "shaped": shaped_meta, "previewWaterKm2": float((wet & ~t.water).sum() * t.dx**2 / 1e6),
        },
    }
    (args.output / "metrics.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    main()
