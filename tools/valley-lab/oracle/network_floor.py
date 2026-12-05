"""Build a connected lab floor and river field from an entire nested drainage graph."""
import argparse
import json
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter, gaussian_filter1d, label, map_coordinates
from scipy.signal import lfilter
from scipy.spatial import cKDTree

from compare import lake_spill_check, metric_window, render_asset
from floor import drainage
from floor_review import read_run
from forcing import Forcing
from run import Terrain
from trunk_floor import smootherstep, supply


@dataclass
class RiverNetwork:
    channel: np.ndarray
    spills: np.ndarray
    receiver: np.ndarray
    downstream_first: np.ndarray
    joins: np.ndarray
    stage: np.ndarray
    discharge: np.ndarray
    edge_length: np.ndarray
    spill_stage: np.ndarray
    measures: dict


def route_network(terrain, source, runoff, threshold, routing=None, paths=(), extra_outlets=()):
    """Route once, then make each authored lake a reservoir with one spill or sink."""
    pitch = terrain.dx
    bed = gaussian_filter(np.where(terrain.water, terrain.level, source), 20 / pitch)
    bed = np.maximum(bed, terrain.floor + .01)
    if routing is not None:
        bed = routing
    fixed = np.concatenate([*paths, np.asarray(extra_outlets, dtype=np.int32)]) if (paths or len(extra_outlets)) else None
    filled, _, receiver, order = drainage(terrain, bed, fixed=fixed)
    if paths:
        for path in paths:
            receiver[path[:-1]] = path[1:]
        order = downstream_order(receiver)
    native_fill, _, _, _ = drainage(terrain, source)
    order = order.astype(np.int32)
    ids = np.arange(source.size, dtype=np.int32)
    lake = terrain.lake.ravel()
    ocean = terrain.ocean.ravel()
    level = terrain.level.ravel()
    rank = np.empty_like(ids)
    rank[order] = ids
    lake_ports = []
    lake_ids = terrain.samples[:, :, 4]
    for lake_id in np.unique(lake_ids[terrain.lake]):
        components, count = label(terrain.lake & (lake_ids == lake_id), np.ones((3, 3)))
        for component in range(1, count + 1):
            cells = np.flatnonzero(components.ravel() == component)
            # The first pixel in downstream order already leads out of this component.
            port = cells[np.argmin(rank[cells])]
            downstream = receiver[port]
            held = (native_fill[port] > level[port] + .5
                    or filled[port] > level[port] + .5
                    or (lake[downstream] and level[downstream] > level[port]))
            receiver[cells] = port
            receiver[port] = port if held else downstream
            lake_ports.append((port, cells, bool(held)))

    wet = terrain.water.ravel()
    discharge = np.where(ocean, 0., runoff.ravel() * pitch**2)
    for node in order[::-1]:
        out = receiver[node]
        if out != node:
            discharge[out] += discharge[node]

    open_rim = terrain.rim.ravel() & ~wet
    terminal = ocean | terrain.rim.ravel() | (receiver == ids)
    channel = (discharge >= threshold) & ~wet & ~terminal
    if not channel.any():
        raise ValueError("No routed channels meet the discharge threshold.")
    edge = np.hypot(ids // source.shape[0] - receiver // source.shape[0],
                    ids % source.shape[0] - receiver % source.shape[0]) * pitch
    enters_lake = channel & lake[receiver]
    joins = np.bincount(receiver[channel], minlength=source.size)
    lake_spills = np.zeros_like(lake)
    for port, _, held in lake_ports:
        if not held and channel[receiver[port]] and discharge[port] >= threshold:
            lake_spills[port] = True

    # Rivers receive an upper stage constraint from overflowing lakes upstream.
    # Other reaches track a smoothed bed, tethered to shared downstream stages.
    cap = np.full(source.size, np.inf)
    for node in order[::-1]:
        out = receiver[node]
        if lake_spills[node]:
            cap[out] = min(cap[out], level[node])
        elif channel[node] and (channel[out] or open_rim[out]):
            cap[out] = min(cap[out], cap[node])
    stage = np.where(wet, level, .7 * source.ravel() + .3 * bed.ravel() + 1.2)
    stage[open_rim] = np.minimum(cap[open_rim], source.ravel()[open_rim] + .1)
    min_gradient = .00008
    for node in order[channel[order]]:
        out = receiver[node]
        lower = min(cap[node], stage[out] + min_gradient * edge[node])
        stage[node] = np.clip(stage[node], lower, cap[node])
        if terrain.floor.ravel()[node] == cap[node]:
            stage[node] = cap[node]

    # Propagate terminal destinations through the same graph used to construct the beds.
    destination = np.empty_like(ids)
    for node in order:
        out = receiver[node]
        destination[node] = node if out == node else destination[out]

    roots = np.unique(destination[channel])
    closed_lakes = [port for port, _, held in lake_ports if held]
    reach_counts = {
        "junctions": int(np.count_nonzero(channel & (joins >= 2))),
        "lakeInletEdges": int(enters_lake.sum()),
        "lakeSpillEdges": int(lake_spills.sum()),
        "lakesWithInflow": sum(bool(np.any(joins[cells])) for _, cells, _ in lake_ports),
        "seaOutlets": int(np.count_nonzero(ocean[roots])),
        "lakeTerminals": int(np.count_nonzero(np.isin(roots, closed_lakes))),
        "boundaryOutlets": int(np.count_nonzero(terrain.rim.ravel()[roots] & ~ocean[roots] & ~lake[roots])),
        "interiorLandTerminals": int(np.count_nonzero(~wet[roots] & ~terrain.rim.ravel()[roots])),
        "uphillEdges": int(np.count_nonzero(stage[channel] < stage[receiver[channel]] - 1e-7)),
        "networkLengthM": float(edge[channel].sum()),
    }
    cap[lake_spills] = level[lake_spills]
    return RiverNetwork(channel, lake_spills, receiver, order, joins, stage, discharge, edge,
                        np.where(np.isfinite(cap), cap, -1e9), reach_counts)


def downstream_order(receiver):
    ids = np.arange(receiver.size, dtype=np.int32)
    distance = (receiver != ids).astype(np.int32)
    node = receiver.copy()
    for _ in range(int(np.ceil(np.log2(receiver.size))) + 1):
        previous = node
        node = node[node]
        distance += distance[previous]
        if np.array_equal(previous, node):
            if np.any(receiver[node] != node):
                break
            return np.argsort(distance, kind="stable")
    raise ValueError("A prescribed river produced a drainage cycle.")


def migrating_bends(line, normal, spacing, bank_bias, freer, fade, mean_width):
    """Let curvature and a downstream flow response move an erodible bank."""
    if len(line) < 8:
        return np.zeros(len(line))
    width = max(12., mean_width)
    memory = np.exp(-spacing / (6.0 * width))
    movement = fade * freer
    offset = .52 * width * gaussian_filter1d(bank_bias, 1.2 * width / spacing) * fade
    bank_limit = (1.8 + .6 * abs(bank_bias)) * width
    for _ in range(124):
        centre = line + normal * offset[:, None]
        velocity = np.gradient(centre, spacing, axis=0)
        acceleration = np.gradient(velocity, spacing, axis=0)
        curvature = np.einsum("ij,ij->i", acceleration, normal)
        curvature /= np.maximum(np.einsum("ij,ij->i", velocity, velocity), .35)
        curvature = gaussian_filter1d(curvature, 2.05 * width / spacing)
        upstream = lfilter([1 - memory], [1, -memory], curvature)
        growth = (1.45 * upstream - .94 * curvature) * width**2
        restraint = np.maximum(0., 1 - (offset / bank_limit)**2)
        change = np.clip(growth * .57, -3.2, 3.2) * restraint + .06 * width * bank_bias
        offset = np.clip(offset + movement * change, -bank_limit, bank_limit)
    return gaussian_filter1d(offset, 1.25 * width / spacing) * fade


def reach_samples(terrain, source, graph, meander, metric_flow=False, migration=False):
    """Round grid corners between shared ports without moving junctions or shores."""
    channel, receiver = graph.channel, graph.receiver
    n, pitch = source.shape[0], terrain.dx
    banks = gaussian_filter(source, 54 / pitch) if metric_flow else None
    lake_entries = np.bincount(receiver[graph.spills], minlength=source.size) > 0
    start = channel & ((graph.joins != 1) | lake_entries)
    # A branch can end at a junction, an authored wet pixel or the lab boundary.
    marked = start | graph.spills
    vertices, properties, ports = [], [], []
    strength = np.zeros(source.size)
    for node in graph.downstream_first[channel[graph.downstream_first]][::-1]:
        strength[receiver[node]] = max(strength[receiver[node]], strength[node] + graph.edge_length[node])
    strength[lake_entries] = np.maximum(strength[lake_entries], 200.)
    for origin in np.flatnonzero(marked):
        nodes = [origin]
        out = receiver[origin]
        while channel[out] and not start[out]:
            nodes.append(out)
            out = receiver[out]
        nodes.append(out)
        nodes = np.asarray(nodes)
        xy = np.column_stack(np.divmod(nodes, n)).astype(float) * pitch
        di = np.r_[0, np.cumsum(np.linalg.norm(np.diff(xy, axis=0), axis=1))]
        distance = np.linspace(0, di[-1], int(np.ceil(di[-1] / 5)) + 1)
        line = np.column_stack([np.interp(distance, di, u) for u in xy.T])
        spacing = distance[1] - distance[0]
        smoothing = 85 if metric_flow else 38
        rounded = gaussian_filter1d(line, smoothing / spacing, axis=0, mode="nearest")
        transition = 1.5 * smoothing if metric_flow else 52
        pinned = smootherstep(np.minimum(distance, distance[-1] - distance) / transition)
        line += pinned[:, None] * (rounded - line)
        stage, flow, age, spill = (np.interp(distance, di, field[nodes]) for field in
                                   (graph.stage, graph.discharge, strength, graph.spill_stage))
        profile = gaussian_filter1d(stage, 44 / spacing, mode="nearest")
        if len(distance) > 4 and profile[0] > profile[-1]:
            graded = np.interp(profile, [profile[-1], profile[0]], [stage[-1], stage[0]])
            stage = np.clip(graded, stage - 12, stage + 12)
        grade = np.maximum(-np.gradient(gaussian_filter1d(stage, 70 / spacing), distance), 0)
        half_water = water_radius(flow, metric_flow)
        terrain_index = np.rint(line / pitch).astype(np.intp)
        rock = np.clip(terrain.erodibility[tuple(terrain_index.T)], .65, 1.3)
        relief = terrain.relief[tuple(terrain_index.T)]
        # Follow the routed reach between fixed ports. A broad, low-gradient
        # valley can support a sinuous channel with wavelength set by its width.
        room = (1 - smootherstep((grade - .004) / .038)) / (1 + relief / 90)
        tangent = np.gradient(rounded, axis=0)
        normal = tangent[:, ::-1] * np.array([1., -1.])
        normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), .1)
        if metric_flow:
            probe = normal * np.maximum(95, 3.4 * half_water)[:, None]
            shoulders = [map_coordinates(banks, ((line + side * probe) / pitch).T, order=1)
                         for side in (-1, 1)]
            asymmetric = np.tanh((shoulders[0] - shoulders[1]) / 6)
            open_ground = np.exp(-np.maximum(np.minimum(*shoulders) - stage - 4, 0) / 12)
            room *= open_ground * (.46 + .54 * (1 - abs(asymmetric)))
            width_factor = np.clip(.96 + .38 * (rock - .9) - 2.2 * grade, .68, 1.2)
            wavelength = (24. + 4. * asymmetric) * half_water * width_factor
        else:
            width_factor = np.ones_like(rock)
            wavelength = (16 + 5 * rock) * half_water
        phase = 2 * np.pi * np.cumsum(spacing / wavelength)
        sign = -1 if (nodes[0] // n + nodes[0] % n) % 2 else 1
        fade = smootherstep(np.minimum(distance, distance[-1] - distance) / np.maximum(160, .31 * wavelength))
        offset = meander * sign * np.sin(phase) * fade * room * np.clip(2.6 * half_water, 0, 106)
        if migration and metric_flow and np.max(half_water) > 8:
            offset = migrating_bends(line, normal, spacing, asymmetric, room, fade,
                                     2 * np.median(half_water * width_factor))
        line += offset[:, None] * normal
        vertices.append(line)
        properties.append(np.column_stack((stage, flow, age, spill, grade, width_factor)))
        ports.append((origin, out))
    return np.concatenate(vertices), np.concatenate(properties), np.asarray(ports)


def water_radius(flow, metric_flow):
    if metric_flow:
        return np.clip(6.2 * (flow / 31557600)**.48, 4, 45)
    return np.clip(21 * (flow / 4e6)**.32, 15, 53)


def shape_network(terrain, source, graph, floor_scale, meander=1., metric_flow=False, wet_threshold=0., migration=False):
    path, attributes, ports = reach_samples(terrain, source, graph, meander, metric_flow, migration)
    pitch = terrain.dx
    y, x = np.indices(source.shape, dtype=float)
    distance, nearest = cKDTree(path).query(np.stack((y * pitch, x * pitch), axis=-1))
    stage, flow, length, spill_stage, grade, width_factor = np.moveaxis(attributes[nearest], -1, 0)
    # Use the reach's confinement and rock rather than the material at each
    # target pixel. This keeps the floor edge monotone across a cross-section.
    centre_y, centre_x = np.rint(path[nearest] / pitch).astype(np.int32).transpose(2, 0, 1)
    relief = terrain.relief[centre_y, centre_x]
    rock = np.clip(terrain.erodibility[centre_y, centre_x], .65, 1.3)
    water_width = water_radius(flow, metric_flow) * width_factor * (1 - .4 * smootherstep(grade / .26))
    if not metric_flow:
        water_width = np.clip(water_width, 15, 53)
    confinement = np.maximum(relief / (relief + 63.), smootherstep(grade / .15))
    width = floor_scale * (153 - 81 * confinement) * rock * np.clip((flow / 4e6)**.24, .62, 1.65)
    width *= .62 + .38 * smootherstep(length / 180)
    width = np.maximum(width, 1.5 * water_width)
    skirt = (128 + .65 * width) * (1 - .36 * confinement)
    cross = distance - water_width
    wet_near = smootherstep(distance / water_width)
    grade_height = stage + .72 + .006 * np.maximum(0., cross)
    # Both the cut and the fill use one C2 blend from the floor into the
    # original shoulder. A separate talus cap created a second edge line.
    weight = 1 - smootherstep((distance - width) / skirt)
    protected = terrain.water | terrain.rim
    weight[protected] = 0
    # Retain steep slopes and avoid overbuilt fill on the outside of the floor.
    # Continuous incision remains a separate operation inside the wet channel.
    change = weight * np.clip(grade_height - source, -42 + 30 * confinement, 16 - 13 * confinement)
    # Smooth the correction enough to soften the Voronoi boundary of branches
    # where separate floor profiles share a junction.
    change = gaussian_filter(change, max(.75, 14 / pitch))
    change[protected] = 0
    height = source + change
    channel_bed = stage - np.clip(2.15 * (flow / 4e6)**.20, 1.8, 4.)
    channel_bed += (grade_height - channel_bed) * wet_near
    core = distance < .76 * water_width
    channel_bed[core] = np.minimum(channel_bed[core], stage[core] - .12)
    height[~protected] = np.minimum(height[~protected], (height + (1 - smootherstep(cross / 20)) *
                                   (channel_bed - height))[~protected])
    terrain.constrain(height)
    height[protected] = source[protected]
    river = ~protected & (distance <= water_width + 6) & (height < stage - .045) & (flow >= wet_threshold)
    # The authored lake uses strict elevation < level for the wet footprint.
    # A spillway can reach that level exactly on the dry shore without
    # changing any lake pixel. Draw its shallow overflow separately.
    shoreline = (~protected & (distance < .92 * water_width) & (terrain.floor > terrain.sea)
                 & (abs(spill_stage - terrain.floor) < .025) & (flow >= wet_threshold))
    height[shoreline] = terrain.floor[shoreline]
    river |= shoreline
    water_stage = np.where(shoreline, terrain.floor + .035, stage)
    connected, _ = label(river | terrain.water, np.ones((3, 3)))
    components = np.bincount(connected[river])
    dry = (distance < width) & ~terrain.water & ~river
    region = metric_window(source.shape[0], pitch, 8192)

    def gentle(h):
        sy, sx = np.gradient(gaussian_filter(h, 16 / pitch), pitch)
        gentle_dry = (np.hypot(sy, sx) < np.tan(np.radians(5))) & dry
        return float(gentle_dry[region].sum() * pitch**2 / 1e6)

    measures = {
        **graph.measures,
        "newWaterKm2": float(river.sum() * pitch**2 / 1e6),
        "riverComponents": int(np.count_nonzero(components)),
        "largestWaterComponentShare": float(components.max(initial=0) / max(river.sum(), 1)),
        "gentleDryFloorKm2In8KmView": [gentle(source), gentle(height)],
        "maxCutM": float(np.max(source - height)),
        "modifiedLandCut95M": float(np.percentile((source - height)[height < source - .02], 95))
        if np.any(height < source - .02) else 0.,
        "maxFillM": float(np.max(height - source)),
        "wetHeightChangeM": float(np.max(abs(height - source)[terrain.water], initial=0)),
        "authoredLakeFootprintChanges": terrain.lake_footprint_changes(height),
        "spillwayFilmCells": int(shoreline.sum()),
    }
    channel, spills, receiver = graph.channel, graph.spills, graph.receiver
    water_component = connected.ravel()
    incoming = np.flatnonzero(channel & terrain.lake.ravel()[receiver])
    coastal = np.flatnonzero(channel & terrain.ocean.ravel()[receiver])
    lake_exits = np.flatnonzero(spills)

    def connected_edges(nodes):
        links = water_component[nodes]
        return [int(np.count_nonzero((links > 0) & (links == water_component[receiver[nodes]]))), len(nodes)]

    measures["wetLakeInlets"] = connected_edges(incoming)
    measures["wetLakeSpills"] = connected_edges(lake_exits)
    measures["wetSeaMouths"] = connected_edges(coastal)
    junctions = channel & (graph.joins >= 2)
    measures["wetJunctions"] = [int(np.count_nonzero(river.ravel() & junctions)), int(junctions.sum())]
    start, end = ports[~(terrain.rim & ~terrain.water).ravel()[ports[:, 1]]].T
    same_component = (water_component[start] > 0) & (water_component[start] == water_component[end])
    measures["wetInteriorReaches"] = [int(same_component.sum()), len(start)]
    if terrain.lake.any():
        measures["lakeSpillBefore"] = lake_spill_check(terrain, source)
        measures["lakeSpillAfter"] = lake_spill_check(terrain, height)
    return height, np.where(river, water_stage, terrain.level), terrain.water | river, measures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path)
    parser.add_argument("bake", type=Path)
    parser.add_argument("parent", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--discharge", type=float, default=3e6, help="Trunk source discharge in m³ per year.")
    parser.add_argument("--floor-scale", type=float, default=1.)
    parser.add_argument("--meander", type=float, default=1., help="Amplitude multiplier for low-gradient bends, from 0 to 1.")
    args = parser.parse_args()
    if not np.isfinite([args.discharge, args.floor_scale]).all() or min(args.discharge, args.floor_scale) <= 0:
        parser.error("Discharge and floor scale must be finite and positive.")
    if not 0 <= args.meander <= 1:
        parser.error("Meander amplitude must be from 0 to 1.")
    terrain = Terrain(args.sample, forcing=Forcing(regional_transport=True))
    before, solve = read_run(args.bake)
    start = time.monotonic()
    graph = route_network(terrain, before, supply(terrain, args.parent, args.bake, solve), args.discharge)
    after, stage, wet, measures = shape_network(terrain, before, graph, args.floor_scale, args.meander)
    measures["seconds"] = time.monotonic() - start
    measures["dischargeThresholdM3PerYear"] = args.discharge
    measures["floorScale"] = args.floor_scale
    measures["meander"] = args.meander
    args.output.mkdir(parents=True, exist_ok=True)
    climate = tuple(terrain.samples[:, :, channel] for channel in (6, 5, 7))
    series = {}
    domain_width = (before.shape[0] - 1) * terrain.dx
    for key, h, z, w in (("proto", before, terrain.level, terrain.water),
                         ("floor", after, terrain.level, terrain.water), ("water", after, stage, wet)):
        series[key] = {"render": render_asset(args.output, key, h, z, w, *climate, terrain.dx, width=domain_width)}
    record = {
        "site": terrain.meta["name"], "siteId": terrain.meta["id"], "biome": terrain.meta["biome"],
        "radius": terrain.meta["radius"], "series": series, "measures": measures,
        "overviewWidth": domain_width - 2 * terrain.dx, "domainWidthM": domain_width, "solve": solve,
    }
    (args.output / "metrics.json").write_text(json.dumps(record, indent=2) + "\n")
    print(json.dumps(measures))


if __name__ == "__main__":
    main()
