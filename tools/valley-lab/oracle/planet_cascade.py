"""Connect authored terrain to the parent planet's drainage in the offline lab."""
import argparse
from heapq import heappop, heappush
import json
import math
import time
from pathlib import Path

import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, label, map_coordinates
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree

from compare import render_asset
from climate_landforms import captured_gullies, evolve, fan_deposition, fjord, surface_relaxation, widen_gullies
from floor_review import read_run
from forcing import Forcing
from network_floor import route_network, shape_network, smootherstep
from run import Terrain

YEAR = 31557600
STYLES = {"lakes": ("alluvial", "bedrock", "fans", "migration"), "coast": ("ice", "fjords", "hanging"),
          "alpine": ("washes", "scree", "badlands"), "plateau": ("washes", "gorges", "benches"),
          "lowland": ("scoured", "drumlins", "outwash")}


def planar(terrain, xy):
    return np.asarray(xy)[..., ::-1] / terrain.dx + (terrain.base.shape[0] - 1) / 2


def raster_points(shape, pitch):
    return (np.moveaxis(np.indices(shape, dtype=np.float32), 0, -1) - (shape[0] - 1) / 2) * pitch


def climate_rates(terrain, past=False):
    humidity, temperature = (terrain.samples[:, :, key].astype(float) for key in (5, 6))
    temperature = temperature * 70 - 30
    if past:
        humidity = np.minimum(1, humidity + .10)
        temperature -= 3.
    rain = 50 + 2550 * np.clip((humidity - .10) / .80, 0, 1)**2
    potential = np.maximum(0, 55 * (temperature + 5))
    return rain, potential


def local_runoff(terrain, past=False, *, wet_season=False):
    rain, potential = climate_rates(terrain, past)
    if wet_season:
        # Annualized wet-half forcing for seasonal connectivity trials.
        rain, potential = 1.3 * rain, .87 * potential
    dryness = potential / rain
    runoff = rain * ((1 + dryness**2.6)**(1 / 2.6) - dryness) / 1000
    runoff[terrain.ocean | terrain.rim] = 0
    return runoff


def seed_point(terrain, xy, inset):
    p = planar(terrain, xy)
    half = (terrain.base.shape[0] - 1) / 2
    if inset:
        border = np.argmax(abs(p - half))
        p[border] = np.clip(p[border], 1, terrain.base.shape[0] - 2)
    return np.clip(p, 0, terrain.base.shape[0] - 1)


def hand_inflow(terrain, handoff, method):
    runoff = local_runoff(terrain)
    flux = np.zeros_like(runoff)
    if method == "edge":
        entries = handoff["boundary"]
    else:
        entries = [edge for edge in handoff["segments"] if edge["enters"]]
    for edge in entries:
        p = seed_point(terrain, edge["a"], True)
        if method == "edge":
            # Spread the flux of this whole coarse face along fine nodes of
            # the same fine boundary. Preserve its integral.
            varying = int(np.argmin(abs(p - (len(runoff) - 1) / 2)))
            width = round(480 / terrain.dx)
            span = np.arange(-width, width + 1)
            nodes = np.broadcast_to(np.rint(p).astype(int), (span.size, 2)).copy()
            nodes[:, varying] = np.clip(nodes[:, varying] + span, 1, len(runoff) - 2)
            weights = np.exp(-.5 * (span * terrain.dx / 210)**2)
        else:
            nodes = np.rint(p).astype(int)[None, :]
            weights = np.ones(1)
        np.add.at(flux, tuple(nodes.T), (weights / weights.sum()) * edge["discharge"] * YEAR / terrain.dx**2)
    return runoff + flux, float(flux.sum() * terrain.dx**2 / YEAR)


def main_reach(handoff, anchor=None):
    edges = handoff["segments"]
    if not edges:
        return []
    perennial = [edge for edge in edges if edge["kind"] == 2]
    usable = perennial or edges
    # Prefer the imported trunk. On a headwater site, walk back from the
    # largest outgoing reach by following the largest contributing tributary.
    core = [edge for edge in usable if edge["core"]]
    core_entries = [edge for edge in core if edge["core"]["enters"]]
    entries = [edge for edge in usable if edge["enters"]]
    by_cell = {edge["cell"]: edge for edge in usable}
    if anchor is not None:
        start = next((edge for edge in edges if edge["cell"] == anchor), None)
        if start is None:
            raise ValueError(f"The selected planet reach {anchor} is absent from this drainage solve.")
        if start["kind"] != 2:
            usable = [edge for edge in edges if edge["kind"] == start["kind"]]
            by_cell = {edge["cell"]: edge for edge in usable}
    elif core_entries or entries:
        start = max(core_entries or entries, key=lambda edge: edge["discharge"])
    else:
        start = max(core or usable, key=lambda edge: edge["discharge"])
    incoming = {}
    for edge in usable:
        incoming.setdefault(edge["to"], []).append(edge)
    while start["cell"] in incoming and not start["enters"]:
        start = max(incoming[start["cell"]], key=lambda edge: edge["discharge"])
    path = [start]
    while path[-1]["to"] in by_cell and not path[-1]["leaves"]:
        path.append(by_cell[path[-1]["to"]])
    return path


def centre_line(reach, spacing=24):
    vertices = np.array([reach[0]["a"], *(edge["b"] for edge in reach)])
    distance = np.r_[0, np.cumsum(np.linalg.norm(np.diff(vertices, axis=0), axis=1))]
    s = np.linspace(0., distance[-1], max(2, int(distance[-1] // spacing) + 1))
    return np.column_stack([np.interp(s, distance, v) for v in vertices.T])


def grade_constrained_path(height, allowed, inlet, outlet, dx, cut_limit, *,
                           receiving_stage=None, receiving_lake=None, extra_inlets=(), extra_outlets=(),
                           bank_offset=0., outlet_levels=None, inlet_level=None, return_stage=False,
                           water_levels=None):
    """Trace a route whose downstream grade can be cut from the native land."""
    rows, columns = height.shape
    head, mouth = (np.ravel_multi_index(point, height.shape) for point in (inlet, outlet))
    heads = {head, *extra_inlets}
    lower = height.ravel() - cut_limit
    cap = height.ravel() - .25
    water = np.isfinite(water_levels).ravel() if water_levels is not None else None
    if water is not None:
        held = water_levels.ravel()
        lower[water] = cap[water] = held[water]
    allowed = allowed.ravel()
    required = np.full(height.size, np.inf)
    distance = np.full(height.size, np.inf)
    ceiling = np.full(height.size, np.inf)
    downstream = np.full(height.size, -1, dtype=np.int32)
    mouths = ([mouth, *extra_outlets] if receiving_lake is None else
              np.flatnonzero(receiving_lake.ravel() & allowed))
    queue = []
    for node in mouths:
        level = cap[node] if receiving_stage is None else receiving_stage
        if outlet_levels is not None:
            level = outlet_levels[node]
        if water is not None and water[node]:
            level = held[node]
        required[node] = ceiling[node] = level
        distance[node] = 0.
        heappush(queue, (required[node], 0., int(node)))
    links = [(dy, dx_i, math.hypot(dy, dx_i) * dx)
             for dy in (-1, 0, 1) for dx_i in (-1, 0, 1) if dy or dx_i]
    bank_caps = [cap] * len(links)
    if bank_offset:
        y, x = np.indices(height.shape, dtype=float)
        for i, (dy, dx_i, span) in enumerate(links):
            a, b = dx_i*bank_offset/span, -dy*bank_offset/span
            left = map_coordinates(height, [y+a, x+b], order=1, mode="nearest")
            right = map_coordinates(height, [y-a, x-b], order=1, mode="nearest")
            bank_caps[i] = np.minimum(cap, np.minimum(left, right).ravel() - .25)
    while queue:
        level, travelled, node = heappop(queue)
        if level != required[node] or travelled != distance[node]:
            continue
        if node in heads:
            path = [node]
            while downstream[path[-1]] >= 0:
                path.append(int(downstream[path[-1]]))
            path = np.asarray(path)
            if not return_stage:
                return path
            coords = np.column_stack(np.unravel_index(path, height.shape))
            drop = np.linalg.norm(np.diff(coords, axis=0), axis=1) * (.00008 * dx)
            if water is not None:
                a, b = path[:-1], path[1:]
                drop[water[a] & water[b] & (held[a] == held[b])] = 0.
            fall = np.r_[0., np.cumsum(drop)]
            stage = np.minimum.accumulate(ceiling[path] + fall) - fall
            if water is not None:
                on_water = water[path]
                stage[on_water] = held[path[on_water]]
            return path, stage
        y, x = divmod(node, columns)
        for direction, (dy, dx_i, span) in enumerate(links):
            j, i = y + dy, x + dx_i
            if not (0 <= j < rows and 0 <= i < columns):
                continue
            before = j*columns + i
            if not allowed[before]:
                continue
            same_pool = water is not None and water[before] and water[node] and held[before] == held[node]
            need = max(lower[before], level + (0. if same_pool else .00008*span))
            steps = travelled + span
            cap_m = bank_caps[direction][before]
            if water is not None and water[before]:
                cap_m = held[before]
            if inlet_level is not None and before in heads:
                cap_m = min(cap_m, inlet_level)
            if need <= cap_m and (need, steps) < (required[before], distance[before]):
                required[before], distance[before], downstream[before] = need, steps, node
                ceiling[before] = cap_m
                heappush(queue, (need, steps, before))
    raise ValueError(f"No river corridor can reach the prescribed outlet within {cut_limit:g} m of excavation.")


def find_corridor(terrain, surface, reach, shore_clearance=0., width=1450., uphill_cost=16., *,
                  avoid=None, cut_limit=None, port_slack=0., bank_offset=0., terminal_stage=None):
    n, dx = len(surface), terrain.dx
    line = centre_line(reach)
    onscreen = cKDTree(line[:, ::-1])
    points = raster_points(surface.shape, dx)
    distance = onscreen.query(points, distance_upper_bound=width)[0]
    start_xy = seed_point(terrain, reach[0]["a"], reach[0]["enters"])
    end_xy = seed_point(terrain, reach[-1]["b"], False)

    if reach[-1]["ocean"]:
        # The finest authored coastline is authoritative at the land/ocean
        # handoff. The top graph owns the approach to it.
        water = np.column_stack(np.nonzero(terrain.ocean & (distance < width)))
        if water.size:
            route_axis = planar(terrain, line)
            stop = water[np.argmin(np.linalg.norm(water - end_xy, axis=1)
                                   + .25 * cKDTree(route_axis).query(water)[0])]
            end_xy = stop

    start = tuple(np.rint(start_xy).astype(int))
    end = tuple(np.rint(end_xy).astype(int))
    possible = (distance < width) & ~terrain.lake
    if shore_clearance:
        possible &= distance_transform_edt(~terrain.lake, sampling=dx) >= shore_clearance
    receiving_lake = None
    if terrain.lake[end]:
        lakes, _ = label(terrain.lake, np.ones((3, 3)))
        receiving_lake = lakes == lakes[end]
        approach = distance_transform_edt(~receiving_lake, sampling=dx) <= shore_clearance
        possible |= (approach | receiving_lake) & (distance < width) & (~terrain.lake | receiving_lake)
    if avoid is not None:
        if avoid[start] or avoid[end]:
            raise ValueError("The permitted planet inlet or outlet crosses an incompatible channel.")
        possible &= ~avoid
    inlets, outlets = [], []
    if cut_limit is not None and port_slack:
        def nearby_ports(point):
            on_border = int(np.argmax(np.abs(np.asarray(point)-(n-1)/2)))
            varied = 1 - on_border
            bed = np.broadcast_to(point, (2*round(port_slack/dx)+1, 2)).copy()
            bed[:, varied] += np.arange(-round(port_slack/dx), round(port_slack/dx)+1)
            bed = np.unique(np.clip(bed, 0, n-1), axis=0)
            bed = bed[possible[tuple(bed.T)]]
            return np.ravel_multi_index(bed.T, surface.shape).tolist()

        if reach[0]["enters"]:
            inlets = nearby_ports(start)
        if reach[-1]["leaves"] and receiving_lake is None and not reach[-1]["ocean"]:
            outlets = nearby_ports(end)
    possible[terrain.rim] = False
    possible[start] = possible[end] = True
    h = gaussian_filter(np.where(terrain.lake, terrain.level, surface), 32 / dx)
    if cut_limit is not None:
        possible.flat[inlets] = possible.flat[outlets] = True
        nodes = grade_constrained_path(h, possible, start, end, dx, cut_limit,
                                       receiving_stage=(float(terrain.level[end]) if receiving_lake is not None
                                                        else terminal_stage),
                                       receiving_lake=receiving_lake, extra_inlets=inlets, extra_outlets=outlets,
                                       bank_offset=bank_offset)
        if receiving_lake is not None:
            entry = np.flatnonzero(receiving_lake.flat[nodes])[0]
            nodes = nodes[:entry + 1]
        return nodes
    position = np.column_stack(np.nonzero(possible))
    node_id = np.full(surface.shape, -1, dtype=np.int32)
    node_id[possible] = np.arange(len(position))
    broad = gaussian_filter(h, 410 / dx)
    valley = np.clip((h - broad + 45.) / 95, 0., 3.)
    distance_cost = 3.2 * (distance[possible] / 720)**2
    height_cost = 1.8 * valley[possible]
    source, target, cost = [], [], []
    ids = np.arange(len(position))
    for dy, east in [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]:
        other = position + [dy, east]
        other = np.clip(other, 0, n - 1)
        neighbor = node_id[tuple(other.T)]
        segment = np.hypot(dy, east)
        valid = (neighbor >= 0) & (neighbor != ids)
        a, b = ids[valid], neighbor[valid]
        uphill = np.maximum(h[tuple(position[b].T)] - h[tuple(position[a].T)], 0)
        local_cost = 1 + .5 * (distance_cost[a] + distance_cost[b] + height_cost[a] + height_cost[b])
        source.append(a)
        target.append(b)
        cost.append(segment * local_cost + uphill_cost * uphill / dx)
    graph = coo_matrix((np.concatenate(cost), (np.concatenate(source), np.concatenate(target))),
                       shape=(len(position), len(position))).tocsr()
    start_id, end_id = node_id[start], node_id[end]
    _, pred = dijkstra(graph, directed=True, indices=start_id, return_predecessors=True)
    path = [end_id]
    while path[-1] != start_id:
        parent = pred[path[-1]]
        if parent < 0:
            raise ValueError("The planetary corridor is blocked on the authored terrain.")
        path.append(parent)
    nodes = np.ravel_multi_index(position[path[::-1]].T, surface.shape)
    if receiving_lake is not None:
        entry = np.flatnonzero(receiving_lake.flat[nodes])[0]
        nodes = nodes[:entry + 1]
    return nodes


def route_case(terrain, surface, handoff, method, reach, guide=None):
    runoff, incoming = hand_inflow(terrain, handoff, method)
    site = terrain.meta["id"]
    threshold = {"lakes": .035, "coast": .09, "alpine": .009, "plateau": .003, "lowland": .075}[site] * YEAR
    if guide is not None:
        if not reach[0]["enters"]:
            # A headwater has only a local catchment. Seed a dry geometry
            # threshold when a top-owned wash is present even at low annual runoff.
            threshold = min(threshold, .009 * YEAR)
        graph = route_network(terrain, surface, runoff, threshold, paths=(guide,))
    else:
        graph = route_network(terrain, surface, runoff, threshold)
    return graph, incoming


def route_match(terrain, graph, reach, guide, incoming):
    line = centre_line(reach, 38.)
    start = seed_point(terrain, reach[0]["a"], reach[0]["enters"])
    a = int(np.ravel_multi_index(np.rint(start).astype(int), terrain.base.shape))
    selected = [a]
    while graph.receiver[a] != a:
        a = graph.receiver[a]
        selected.append(a)
    cells = np.column_stack(np.unravel_index(selected, terrain.base.shape))
    points = (cells[:, ::-1] - (terrain.base.shape[0] - 1) / 2) * terrain.dx
    separation = cKDTree(points).query(line)[0]
    target = np.array(reach[-1]["b"])
    if reach[-1]["ocean"] and terrain.ocean[raster_index(terrain, selected[-1])]:
        endpoint = "sea"
    elif reach[-1]["leaves"]:
        endpoint = "boundary"
    else:
        endpoint = "interior"
    trunk_drainage = 0
    if guide is not None:
        # Follow local tributaries into the imposed route using the exact same graph.
        joins = np.zeros(graph.channel.size, dtype=bool)
        joins[guide] = True
        for i in graph.downstream_first:
            if graph.receiver[i] != i:
                joins[i] |= joins[graph.receiver[i]]
        near_massif = terrain.base.ravel() > np.percentile(terrain.base, 83)
        trunk_drainage = int((joins & graph.channel & near_massif).sum())
    return {
        "inflowM3s": incoming,
        "percentWithin2Km": float(np.mean(separation <= 2000) * 100),
        "meanTrunkOffsetM": float(separation.mean()),
        "outletOffsetM": float(np.linalg.norm(points[-1] - target)), "outlet": endpoint,
        "highGroundChannelCellsJoiningTrunk": trunk_drainage,
        "entryDischargeM3s": float(graph.discharge[selected[0]] / YEAR),
        "downstreamDischargeM3s": float(graph.discharge[selected[-1]] / YEAR),
    }


def raster_index(terrain, node):
    return np.unravel_index(node, terrain.base.shape)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("samples", type=Path)
    cli.add_argument("handoff", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--archive", type=Path, help="Include the earlier teacher as a control.")
    cli.add_argument("--years", type=int, default=720_000)
    cli.add_argument("--step", type=int, default=4500)
    cli.add_argument("--migration-only", action="store_true", help="Run the lake-district bend control on the native plain.")
    args = cli.parse_args()
    if args.years <= 0 or args.step <= 0:
        cli.error("Landscape age and timestep must be positive.")
    terrain = Terrain(args.samples, forcing=Forcing(regional_transport=True))
    handoff = json.loads(args.handoff.read_text())
    if (handoff["spacing"] != terrain.dx or handoff["half"] != (len(terrain.base) - 1) * terrain.dx / 2
            or any(handoff["site"][key] != terrain.meta[key] for key in ("id", "lat", "lon"))):
        cli.error("The handoff and fine samples must describe the same site and domain.")
    args.output.mkdir(parents=True, exist_ok=True)
    reach = main_reach(handoff)
    base = terrain.base.astype(float)
    site = handoff["site"]["id"]
    series, experiments = {}, {}
    climate = tuple(terrain.samples[:, :, key] for key in (6, 5, 7))

    def add(key, title, height, level=terrain.level, wet=terrain.water, measures=None):
        series[key] = {"title": title, "measures": measures,
                       "render": render_asset(args.output, key, height, level, wet,
                                              *climate, terrain.dx, width=2 * handoff["half"])}

    add("proto", "Unfiltered terrain", base)
    if args.archive:
        archive, _ = read_run(args.archive)
        add("archive", "Earlier regional teacher", archive)
    guide = find_corridor(terrain, base, reach)
    for method in ("point", "edge", "corridor"):
        start = time.monotonic()
        graph, incoming = route_case(terrain, base, handoff, method, reach, guide if method == "corridor" else None)
        experiments[method] = route_match(terrain, graph, reach, guide if method == "corridor" else None, incoming)
        if method == "corridor":
            candidate, level, wet, report = shape_network(terrain, base, graph, 1., .65, metric_flow=True,
                                                          wet_threshold=np.inf if site in ("alpine", "plateau") else .25 * YEAR)
            add("candidate", "Planet-routed reference", candidate, level, wet)
            experiments[method]["floor"] = report
        experiments[method]["seconds"] = time.monotonic() - start
    past_runoff = local_runoff(terrain, past=True)
    evolved = {}
    styles = ("migration",) if args.migration_only else STYLES[site]
    for style in styles:
        start = time.monotonic()
        print(f"{site} {style}", flush=True)
        if site == "coast":
            h, z, w, measures = fjord(terrain, base, guide, style)
        else:
            h = base
            if style in ("bedrock", "badlands", "gorges", "benches"):
                h = evolve(terrain, base, guide, past_runoff, style, args.years, args.step)
                evolved[style] = h
            if style in ("scree", "scoured", "drumlins", "outwash"):
                h = surface_relaxation(terrain, base, style)
            if style == "fans":
                h = widen_gullies(terrain, evolved["bedrock"], guide)
                fan_graph, _ = route_case(terrain, h, handoff, "corridor", reach, guide)
                h = fan_deposition(terrain, h, fan_graph)
            if style == "scree":
                h = fan_deposition(terrain, h, graph)
            shaped, incoming = route_case(terrain, h, handoff, "corridor", reach, guide)
            width = 1.55 if style in ("alluvial", "migration") else .57 if style in ("gorges", "benches", "badlands") else 1.
            bend = .84 if site == "lakes" else .17
            wet_threshold = np.inf if site in ("alpine", "plateau") else .25 * YEAR
            h, z, w, measures = shape_network(terrain, h, shaped, width, bend, metric_flow=True,
                                              wet_threshold=wet_threshold, migration=style == "migration")
            measures["routing"] = route_match(terrain, shaped, reach, guide, incoming)
            if site == "lakes":
                area, capture, upland = captured_gullies(terrain, h, guide)
                developed = upland & (area >= 165_000)
                measures["uplandGullyCellsReachingTrunk"] = [int((developed & capture).sum()), int(developed.sum())]
        measures["seconds"] = time.monotonic() - start
        add(style, "Migrating bends" if style == "migration" else style.capitalize(), h, z, w, measures)
    mid = np.asarray(reach[len(reach) // 2]["a"])
    output = {"site": terrain.meta["name"], "siteId": site, "radius": terrain.meta["radius"],
              "biome": terrain.meta["biome"], "series": series, "overviewWidth": 2 * handoff["half"] - 2 * terrain.dx,
              "detailFocus": np.clip(mid, -4400, 4400).tolist(), "climate": handoff["climate"],
              "route": reach, "experiments": experiments,
              "offlineAges": {"years": args.years, "step": args.step}}
    (args.output / "metrics.json").write_text(json.dumps(output, indent=2) + "\n")
    print(json.dumps(experiments))


if __name__ == "__main__":
    main()
