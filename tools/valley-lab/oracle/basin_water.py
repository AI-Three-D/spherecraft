"""Compare a routed river with the fine terrain's native basin and spill."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter, gaussian_filter1d, label, map_coordinates, spline_filter
from scipy.optimize import isotonic_regression

from compare import render_asset
from floor import drainage
from planet_cascade import find_corridor, hand_inflow, local_runoff, main_reach, YEAR
from run import Terrain


def natural_basin(terrain, handoff, inflow_handoff=None):
    h = terrain.base.astype(float)
    routing_ground = gaussian_filter(h, 16 / terrain.dx)
    reach = main_reach(handoff)
    guide = find_corridor(terrain, h, reach)
    runoff, external = hand_inflow(terrain, inflow_handoff or handoff, "edge")
    filled, flux, receiver, order = drainage(terrain, routing_ground, unit_flux=runoff)
    fill = filled.reshape(h.shape)
    regions, count = label((fill - routing_ground > .15) & ~terrain.water)
    hits = np.bincount(regions.ravel()[guide], minlength=count + 1)
    hits[0] = 0
    chosen = int(np.argmax(hits))
    if hits[chosen] == 0:
        raise ValueError("The fine terrain has no native depression along this parent route.")
    core = regions == chosen
    in_core = core.ravel()
    port = order[np.argmax(in_core[order])]
    spill = float(filled[port])
    catchment = in_core.copy()
    for i in order:
        catchment[i] |= catchment[receiver[i]]
    # This side of the spill has one native receiver. Preserve the basin
    # shape and trace where excess water would go at the spill elevation.
    outlet = int(receiver[port])
    spill_nodes = [int(port), outlet]
    while receiver[outlet] != outlet:
        outlet = int(receiver[outlet])
        spill_nodes.append(outlet)
    terminal = tuple(np.unravel_index(outlet, h.shape))
    temperature = terrain.samples[..., 6] * 70 - 30
    humidity = terrain.samples[..., 5]
    p = .05 + 2.55 * np.clip((humidity - .1) / .8, 0, 1)**2
    e = np.maximum(0., .055 * 1.1 * (temperature + 5))
    land_runoff = local_runoff(terrain)
    lake_exchange = p - e - land_runoff
    catchment_flow = runoff.ravel()[catchment].sum() * terrain.dx**2 / YEAR
    basin = (regions == chosen) & (h < spill) & (terrain.floor < spill) & ~terrain.water
    moisture = lake_exchange[basin] * (terrain.dx**2 / YEAR)
    depths = h[basin]
    sort = np.argsort(depths)
    net = catchment_flow + np.cumsum(moisture[sort])
    equilibria = np.flatnonzero(net <= 0.)
    stage = spill if not net.size or net[-1] > 0 else depths[sort[equilibria[0]]]
    wet = basin & (h < stage)
    remaining_flux = catchment_flow + lake_exchange[wet].sum() * (terrain.dx**2 / YEAR)
    backwater = terrain.water | wet
    levels = np.where(wet, stage, terrain.level)
    bed = routing_ground.ravel()[guide]
    stats = {
        "forcedRouteLengthM": float(np.linalg.norm(np.diff(np.column_stack(
            np.unravel_index(guide, h.shape)), axis=0), axis=1).sum() * terrain.dx),
        "routePointsInDepression": int(hits[chosen]),
        "minimumDownstreamBreachM": float(np.max(bed - np.minimum.accumulate(bed))),
        "nativeSpillM": spill, "waterStageM": float(stage),
        "nativeSpillLocationM": [(int(i)-(len(h)-1)/2)*terrain.dx for i in np.unravel_index(port, h.shape)],
        "inlandSpillTerminalM": [(int(i)-(len(h)-1)/2)*terrain.dx for i in terminal],
        "spillTerminalAtSea": bool(terrain.ocean[terminal]),
        "addedLakeKm2": float(wet.sum() * terrain.dx**2 / 1e6),
        "maximumDepthM": float(np.max(stage - h[wet], initial=0.)),
        "lakeVolumeKm3": float(np.sum(stage - h[wet]) * terrain.dx**2 / 1e9),
        "catchmentKm2": float(catchment.sum() * terrain.dx**2 / 1e6),
        "importedDomainFlowM3s": external,
        "estimatedLakeInflowM3s": float(catchment_flow),
        "estimatedSpillOutflowM3s": float(max(0., remaining_flux)) if stage == spill else 0.,
    }
    reaches = []
    if stage == spill and len(spill_nodes) > 2:
        reaches.append((np.asarray(spill_nodes), remaining_flux))
    entries = np.flatnonzero(~in_core & in_core[receiver])
    if entries.size:
        entry = int(entries[np.argmax(flux[entries])])
        flow_m3s = float(flux[entry] * terrain.dx**2 / YEAR)
        upstream = (flux > .10 * YEAR / terrain.dx**2) & ~in_core
        strongest = {}
        for i in np.flatnonzero(upstream):
            to = receiver[i]
            if to != i and (to not in strongest or flux[strongest[to]] < flux[i]):
                strongest[to] = i
        inlet = [int(receiver[entry]), entry]
        while inlet[-1] in strongest:
            inlet.append(int(strongest[inlet[-1]]))
        if stage == spill and len(inlet) > 3:
            reaches.append((np.asarray(inlet[::-1]), flow_m3s))
    channels, additional = overflow_chain(terrain, h, fill, regions, chosen, reaches, backwater, levels, lake_exchange)
    stats["exportedWaterConnections"] = len(channels)
    stats["connectedIntermediateLakes"] = additional
    return h, levels, backwater, stats, channels


def overflow_chain(terrain, height, fill, regions, chosen, reaches, wet, levels, exchange):
    """Split an overflow route at independently flooded native basins."""
    linked = {chosen}
    for nodes, flow in reaches:
        for i in np.unique(regions.ravel()[nodes]):
            if not i or i in linked:
                continue
            take = regions == i
            spill = float(np.min(fill[take]))
            possible = take & (height < spill) & (terrain.floor < spill) & ~terrain.water
            area = possible.sum() * terrain.dx**2
            flood_height = spill - height[possible]
            if area < 40_000 or flood_height.max(initial=0) < 4:
                continue
            if flow + exchange[possible].sum() * terrain.dx**2 / YEAR <= 0:
                continue
            linked.add(i)
            wet[possible] = True
            levels[possible] = spill
    channels = []
    for nodes, flow in reaches:
        stage = np.where(wet.ravel()[nodes], levels.ravel()[nodes], -np.inf)
        is_dry = ~np.isfinite(stage)
        split = np.flatnonzero(np.diff(np.r_[False, is_dry, False]))
        for first, last in split.reshape(-1, 2):
            start = float(stage[first - 1]) if first > 0 else None
            end = float(stage[last]) if last < len(nodes) else None
            section = nodes[max(0, first - 1):min(len(nodes), last + 1)]
            if len(section) >= 3:
                channels.append(lake_reach(terrain, height, section, flow, start, end))
    return channels, len(linked) - 1


def lake_reach(terrain, height, nodes, flow, start, end):
    """Use the native steepest route and pin its lake endpoints."""
    native = np.column_stack(np.unravel_index(nodes, height.shape))
    path = (native - (len(height) - 1) / 2) * terrain.dx
    length = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    t = np.linspace(0., length[-1], max(3, int(np.ceil(length[-1] / 5.)) + 1))
    ds = t[1] - t[0]
    path = np.column_stack([np.interp(t, length, axis) for axis in path.T])
    rounded = gaussian_filter1d(path, 36 / ds, axis=0, mode="nearest")
    keep = np.clip(np.minimum(t, t[-1] - t) / 90, 0, 1)
    path += keep[:, None] * (rounded - path)
    z = map_coordinates(height, (path / terrain.dx + (len(height) - 1) / 2).T, order=1)
    z = gaussian_filter1d(z, 31 / ds, mode="nearest") - .6
    grade = .00012 * t
    upper = start if start is not None else np.inf
    lower = end + grade[-1] if end is not None else -np.inf
    if upper < lower:
        grade[:] = 0.
        lower = end if end is not None else -np.inf
    stage_profile = isotonic_regression(np.clip(z + grade, lower, upper), increasing=False).x - grade
    if start is not None:
        stage_profile[0] = start
    if end is not None:
        stage_profile[-1] = end
    half_width = float(np.clip(6.2 * max(flow, .05)**.43, 3., 16.))
    return {"path": path.tolist(), "stage": stage_profile.tolist(),
            "half_water": [half_width] * len(path), "depth": [1.65] * len(path),
            "srcLevel": start, "destLevel": end}


def ground_for_field(path, terrain, ground, level, wet):
    pitch = 4
    width = (len(ground) - 1) * terrain.dx
    coordinates = np.arange(width // pitch + 1) * pitch / terrain.dx
    surface = spline_filter(ground, order=3)
    with path.open("wb") as output:
        for i in range(0, len(coordinates), 32):
            yy, xx = np.meshgrid(coordinates[i:i + 32], coordinates, indexing="ij")
            grid = np.array([yy, xx])
            z = map_coordinates(surface, grid, order=3, mode="mirror", prefilter=False)
            at = tuple(np.rint(grid).astype(np.intp))
            stage = np.where(wet[at], level[at], -1e9)
            np.stack([z, stage], axis=-1).astype("<f4").tofile(output)
    return {"size": len(coordinates), "spacing": pitch}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path)
    parser.add_argument("handoff", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--inflow-handoff", type=Path, help="Use upstream fluxes from an updated planet solve.")
    parser.add_argument("--river-field-input", action="store_true", help="Export native inflow and outlet reaches.")
    args = parser.parse_args()
    terrain = Terrain(args.sample)
    paths = [args.handoff] + ([args.inflow_handoff] if args.inflow_handoff else [])
    handoffs = [json.loads(p.read_text()) for p in paths]
    for handoff in handoffs:
        if (any(terrain.meta[k] != handoff["site"][k] for k in ("id", "lat", "lon")) or
                handoff["radius"] != terrain.meta["radius"] or handoff["spacing"] != terrain.dx or
                handoff["half"] * 2 != (len(terrain.base)-1)*terrain.dx):
            parser.error("The handoff and fine sample must describe the same place.")
    args.output.mkdir(parents=True, exist_ok=True)
    h, level, wet, checks, channels = natural_basin(terrain, *handoffs)
    climate = [terrain.samples[..., i] for i in (6, 5, 7)]
    width = (len(h) - 1) * terrain.dx if args.river_field_input else 8192
    series = {
        "proto": render_asset(args.output, "proto", h, terrain.level, terrain.water, *climate, terrain.dx, width=width),
        "basin": render_asset(args.output, "basin", h, level, wet, *climate, terrain.dx, width=width),
    }
    metrics = {k: terrain.meta[k] for k in ("biome", "radius")}
    metrics.update(site=terrain.meta["name"], siteId=terrain.meta["id"], checks=checks,
                   series={key: {"render": value} for key, value in series.items()})
    if terrain.meta["id"] == "lowland":
        metrics["groundPose"] = [-1.4, 2200, -500, 400, 270]
    if args.river_field_input:
        if not channels:
            parser.error("The depression has no connected reaches to send to the river field.")
        metrics["fieldGround"] = ground_for_field(args.output / "naturalForField.f32", terrain, h, level, wet)
        metrics["fieldRenderBase"] = "basin"
        metrics["overviewWidth"] = width
        (args.output / "stations.json").write_text(json.dumps(
            {"site": terrain.meta, **channels[0], "feeders": channels[1:]}, separators=(",", ":")))
    (args.output / "metrics.json").write_text(json.dumps(metrics, indent=2) + "\n")
    print(json.dumps(checks))


if __name__ == "__main__":
    main()
