"""Offline, sediment-limited aggradation of hydraulically connected valley floors."""
import argparse
import json
from pathlib import Path
import time

import fastscapelib as fs
import numpy as np
from scipy.ndimage import (
    binary_dilation, binary_propagation, distance_transform_edt, gaussian_filter,
    map_coordinates, maximum_filter, rotate,
)

from compare import lake_spill_check, metric_window
from forcing import Forcing
from run import Terrain


def drainage(terrain, surface, unit_flux=None, fixed=None):
    grid = fs.RasterGrid(surface.shape, [terrain.dx] * 2, fs.NodeStatus.FIXED_VALUE)
    graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.SingleFlowRouter()])
    outlets = terrain.rim | terrain.ocean
    if fixed is not None:
        outlets = outlets.copy()
        outlets.ravel()[fixed] = True
    graph.base_levels = np.flatnonzero(outlets)
    filled = graph.update_routes(np.where(terrain.water, terrain.level, surface)).ravel().copy()
    area = graph.accumulate(np.where(terrain.ocean, 0., 1. if unit_flux is None else unit_flux)).ravel()
    route = graph.impl()
    return filled, area, route.receivers[:, 0].copy().astype(np.int32), route.nodes_indices_bottomup.copy()


def distributed_area(terrain, surface):
    grid = fs.RasterGrid(surface.shape, [terrain.dx] * 2, fs.NodeStatus.FIXED_VALUE)
    graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.MultiFlowRouter(4)])
    graph.base_levels = np.flatnonzero(terrain.rim | terrain.ocean)
    graph.update_routes(np.where(terrain.water, terrain.level, surface))
    return graph.accumulate(np.where(terrain.ocean, 0., 1.)).ravel()


def orientation_support(terrain, surface, threshold):
    """Test whether the reach exists on a differently oriented routing grid."""
    degrees = 23
    rotated = rotate(np.where(terrain.water, terrain.level, surface), degrees, reshape=False, order=1, mode="nearest")
    ocean = rotate(terrain.ocean, degrees, reshape=False, order=0, mode="nearest")
    grid = fs.RasterGrid(surface.shape, [terrain.dx] * 2, fs.NodeStatus.FIXED_VALUE)
    graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.SingleFlowRouter()])
    graph.base_levels = np.flatnonzero(terrain.rim | ocean)
    graph.update_routes(rotated)
    area = graph.accumulate(np.where(ocean, 0., 1.))
    limit = rotate(threshold.reshape(surface.shape), degrees, reshape=False, order=1, mode="nearest")
    possible = (area >= .65 * limit) & ~ocean
    distance = distance_transform_edt(~possible, sampling=terrain.dx)
    return (rotate(distance, -degrees, reshape=False, order=1, mode="nearest") <= 72).ravel()


def outlet_protection(terrain, receiver, downstream_first):
    # Freeze each authored lake's existing outflow path on the unfilled bed.
    # Protection follows the graph through any intervening lake to the domain outlet.
    downstream = terrain.lake.ravel().copy()
    for node in downstream_first[::-1]:
        if downstream[node]:
            downstream[receiver[node]] = True
    return downstream.reshape(terrain.base.shape) | terrain.rim | terrain.water


def along_channel(filled, receiver, dx, span=288):
    """Summarize channel grade over a fixed metric reach."""
    ids = np.arange(receiver.size, dtype=np.int32)
    node = ids.copy()
    distance = np.zeros_like(filled)
    n = round(np.sqrt(receiver.size))
    for _ in range(round(span / dx)):
        other = receiver[node]
        dy = other // n - node // n
        east = other % n - node % n
        distance += dx * np.hypot(dy, east)
        node = other
    return (filled - filled[node]) / np.maximum(distance, dx), node


def low_bank(surface, downstream, channel, dx):
    """Estimate accommodation from the lower wall on the two sides of a reach."""
    n = surface.shape[0]
    nodes = np.flatnonzero(channel)
    y, x = np.divmod(nodes, n)
    ey, ex = np.divmod(downstream[nodes], n)
    norm = np.maximum(np.hypot(ey - y, ex - x), 1)
    nx, ny = (ey - y) / norm, (x - ex) / norm
    banks = []
    for metres in (128, 208):
        offset = metres / dx
        left = map_coordinates(surface, [y + ny * offset, x + nx * offset], order=1, mode="nearest")
        right = map_coordinates(surface, [y - ny * offset, x - nx * offset], order=1, mode="nearest")
        banks.append(np.minimum(left, right))
    ceiling = np.full(surface.size, np.inf)
    ceiling[nodes] = np.minimum(*banks)
    return ceiling


def segments(channel, receiver, order, wet, dx):
    """Assign source slopes to the first trunk they drain into and group the trunk into reaches."""
    direct = np.full(receiver.size, -1, dtype=np.int32)
    reach = direct.copy()
    length = np.zeros(receiver.size, dtype=np.float32)
    n = round(np.sqrt(receiver.size))
    for node in order:
        out = receiver[node]
        if wet[node] or out == node:
            continue
        if channel[node]:
            direct[node] = node
            spacing = dx * (1.41421356 if node // n != out // n and node % n != out % n else 1.)
            if reach[out] < 0 or not channel[out] or length[out] + spacing > 420:
                reach[node] = node
            else:
                reach[node] = reach[out]
                length[node] = length[out] + spacing
        else:
            direct[node] = direct[out]
            reach[node] = reach[out]
    return direct, reach


def stage_limits(height, channel, receiver, order, relief, grade, ceiling, terrain, accommodation):
    # Larger accommodation develops in deep, low-gradient valleys. Steeper reaches
    # retain the original bed profile and pass the sediment onward.
    headroom = accommodation * (8 + 39 * relief / (relief + 56))
    headroom *= np.clip((.088 - grade) / .066, 0, 1)
    stage = np.clip(height + headroom, height, np.maximum(height, ceiling))
    stage[~channel] = height[~channel]
    dx = terrain.dx
    for node in order:
        if channel[node] and channel[receiver[node]]:
            stage[node] = np.clip(stage[node], height[node], max(height[node], stage[receiver[node]] + .072 * dx))
    return stage


def valley_metrics(terrain, height, channel, direct, region):
    dx = terrain.dx
    sy, sx = np.gradient(gaussian_filter(height, 16 / dx), dx)
    slope = np.degrees(np.arctan(np.hypot(sx, sy)))
    near = distance_transform_edt(~channel, sampling=dx) <= 320
    occupied = direct.reshape(height.shape) >= 0
    eligible = near & occupied & (slope < 5) & ~terrain.water
    berth = binary_dilation(channel, iterations=max(1, round(24 / dx)))
    floors = binary_propagation(eligible & berth, mask=eligible)
    edge = binary_dilation(floors) & ~floors & occupied & ~terrain.water
    nearby_wall = maximum_filter(slope, size=2 * max(1, round(64 / dx)) + 1) > 35
    edge = edge[region]
    land = ~terrain.water[region]
    return {
        "landUnder5": float(np.mean(slope[region][land] < 5)),
        "landOver35": float(np.mean(slope[region][land] > 35)),
        "connectedFlatKm2": float(floors[region].sum() * dx**2 / 1e6),
        "floorEdgeWallShare64M": float((edge & nearby_wall[region]).sum() / edge.sum()) if edge.any() else None,
        "channelCellsInCrop": int(channel[region].sum()),
    }


def settle(terrain, surface, years, accommodation=1., preserve_bed=False, uncapped_stage=False):
    dx, shape = terrain.dx, surface.shape
    smoothed = gaussian_filter(surface, 18 / dx)
    filled, area, receiver, order = drainage(terrain, smoothed)
    _, _, native_receiver, native_order = drainage(terrain, surface)
    sheltered = outlet_protection(terrain, native_receiver, native_order).ravel()
    relief = terrain.relief.ravel()
    grade, downstream = along_channel(filled, receiver, dx)
    wet = terrain.water.ravel()
    threshold = (1.5 + 1.4 * relief / (relief + 70)) * 1e6
    channel = (area >= threshold) & ~wet & ~terrain.rim.ravel() & (receiver != np.arange(area.size))
    if not uncapped_stage:
        # Priority flood can route a straight D8 line through an almost planar
        # plain. Dispersed flow must independently support the same reach
        # before concentrated flood deposition can raise it.
        supported = distributed_area(terrain, smoothed) >= .24 * threshold
        supported &= orientation_support(terrain, smoothed, threshold)
        channel &= supported
    direct, reach = segments(channel, receiver, order, wet, dx)
    ceiling = np.inf if uncapped_stage else low_bank(smoothed, downstream, channel, dx)
    stage = stage_limits(filled, channel, receiver, order, relief, grade, ceiling, terrain, accommodation)
    connected = direct >= 0
    origin = np.maximum(direct, 0)

    # Connected accommodation can receive flood sediment. An outlet path and the
    # original wet cells are exempt even when the stage would otherwise fill them.
    n = shape[0]
    ids = np.arange(area.size)
    distance = dx * np.hypot(ids // n - origin // n, ids % n - origin % n)
    width = accommodation * (190 + 270 * relief / (relief + 75))
    remaining = np.clip((1 - distance / width[origin]) / .27, 0, 1)
    enabled = connected & (remaining > 0) & (grade[origin] < .085)
    original = surface.ravel()
    draft = (stage[origin] - filled[origin]).reshape(shape)
    blend = enabled.reshape(shape)
    smooth_depth = gaussian_filter(np.where(blend, draft, 0.), 35 / dx)
    smooth_mask = gaussian_filter(blend.astype(float), 35 / dx)
    smooth_depth /= np.maximum(smooth_mask, 1e-8)
    target = filled[origin] + np.minimum(stage[origin] - filled[origin], smooth_depth.ravel())
    # Maintain shallow relief in the occupied bed, relative to the same alluvial
    # grade as the neighbouring floodplain.
    distance_to_trunk = distance_transform_edt(~channel.reshape(shape), sampling=dx).ravel()
    bed_width = np.clip(7 * (area[origin] / 1e6)**.31, 8, 42)
    bed = np.clip(1 - distance_to_trunk / np.maximum(bed_width, dx), 0, 1)
    target -= bed * np.clip(1.5 + .026 * bed_width, 1.5, 3.0)
    # Guard against using priority flood's fictitious raised upstream bed as
    # sediment accommodation where the bed itself was never freely draining.
    target -= np.maximum(0, filled[origin] - original[origin] - 1.5)
    demand = np.where(enabled & ~sheltered, remaining * np.maximum(0, target - original), 0.)
    if not uncapped_stage:
        # A deep virtual spill is not overbank access. Fade storage out before
        # using it to bury isolated depressions connected only by priority fill.
        virtual = filled - smoothed.ravel()
        demand *= np.clip((6 - virtual) / 4, 0, 1)
    if preserve_bed:
        demand[distance_to_trunk <= np.maximum(bed_width, dx)] = 0

    # One offline accounting pass. Only net excavated material inside the
    # simulated nest is available. The mobile fraction excludes fines exported
    # immediately. Deposit upstream first, export unsatisfied supply downstream.
    source_height = (terrain.base + years * terrain.uplift).ravel()
    produced = np.where(terrain.active.ravel(), source_height - original, 0.)
    valid = reach >= 0
    requested = np.bincount(reach[valid], demand[valid], minlength=area.size)
    supply = .72 * np.maximum(0, np.bincount(reach[valid], produced[valid], minlength=area.size))
    incoming = supply.sum()
    fraction = np.zeros_like(area)
    anchors = channel & (reach == ids)
    for node in order[::-1]:
        if not anchors[node]:
            continue
        used = min(supply[node], requested[node])
        if requested[node] > 0:
            fraction[node] = used / requested[node]
        downstream = reach[receiver[node]]
        if downstream >= 0 and downstream != node:
            supply[downstream] += supply[node] - used
    deposit = np.where(valid, fraction[np.maximum(reach, 0)] * demand, 0.).reshape(shape)
    if not uncapped_stage:
        # Let the settled load spread over a finite footprint inside the
        # available accommodation. Export any material rejected by the cap.
        deposit = np.minimum(demand.reshape(shape), gaussian_filter(deposit, 42 / dx))
    if deposit.sum() > incoming * (1 + 1e-10):
        raise RuntimeError("Deposited sediment exceeds supply.")
    out = surface + deposit
    if not np.array_equal(out[terrain.water], surface[terrain.water]):
        raise RuntimeError("The fill moved an authored wet sample.")
    crop = metric_window(shape[0], dx, 4096 if shape[0] * dx < 10_000 else 8192)
    trunk = channel.reshape(shape)
    report = {
        "spacingM": dx, "accommodation": accommodation, "preserveBed": preserve_bed,
        "uncappedStage": uncapped_stage,
        "mobileVolumeM3": float(incoming * dx**2),
        "depositedVolumeM3": float(deposit.sum() * dx**2),
        "unsettledVolumeM3": float((incoming - deposit.sum()) * dx**2),
        "maxDepositM": float(deposit.max()),
        "cropAreaWithOver2MDepositKm2": float((deposit[crop] > 2).sum() * dx**2 / 1e6),
        "terrainBefore": valley_metrics(terrain, surface, trunk, direct, crop),
        "terrainAfter": valley_metrics(terrain, out, trunk, direct, crop),
    }
    if terrain.lake.any():
        report["spillBefore"] = lake_spill_check(terrain, surface)
        report["spillAfter"] = lake_spill_check(terrain, out)
    return out, deposit, report


def preview_water(terrain, height):
    """Display a shallow local stage on the final routed terrain for visual inspection."""
    filled, area, receiver, _ = drainage(terrain, height)
    dx = terrain.dx
    grade, _ = along_channel(filled, receiver, dx)
    land = ~terrain.water.ravel()
    stage = height.ravel() + np.clip(.65 + .30 * np.log1p(area / 1e6), .65, 2.4)
    source = land & (area > 3e6) & (grade < .072) & (filled - height.ravel() < .30) & ~terrain.rim.ravel()
    if not source.any():
        return terrain.water, terrain.level
    route = source.reshape(height.shape)
    distance, nearest = distance_transform_edt(~route, sampling=dx, return_indices=True)
    near = np.ravel_multi_index(tuple(nearest), height.shape)
    width = np.clip(8.5 * (area[near] / 1e6)**.33, 10, 46)
    river_level = stage[near]
    candidate = (distance <= width) & (river_level > height + .05) & ~terrain.water
    river = binary_propagation(route & candidate, mask=candidate)
    return terrain.water | river, np.where(river, river_level, terrain.level)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fine", type=Path)
    parser.add_argument("erosion", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--accommodation", type=float, default=1.)
    parser.add_argument("--preserve-bed", action="store_true")
    parser.add_argument("--uncapped-stage", action="store_true", help="Ablation without the lower-bank limit.")
    args = parser.parse_args()
    if not np.isfinite(args.accommodation) or args.accommodation <= 0:
        parser.error("Accommodation is a positive scale.")
    t = Terrain(args.fine, forcing=Forcing(regional_transport=True))
    meta = json.loads(args.erosion.with_suffix(".json").read_text())
    with np.load(args.erosion) as model:
        surface = model["height"].astype(float)
        if surface.shape != t.base.shape:
            raise ValueError("The erosion sample grid and the fill grid differ.")
    start = time.monotonic()
    h, deposit, report = settle(t, surface, meta["years"], args.accommodation, args.preserve_bed, args.uncapped_stage)
    report["fillSeconds"] = time.monotonic() - start
    args.output.parent.mkdir(parents=True, exist_ok=True)
    np.savez(args.output, height=h.astype("f4"), deposit=deposit.astype("f4"))
    args.output.with_suffix(".json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
