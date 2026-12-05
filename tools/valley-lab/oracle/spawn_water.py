"""Refine authored lake spills on the shared spawn watershed."""
import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, gaussian_filter1d, label, map_coordinates, minimum_filter
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree

from basin_water import lake_reach
from compare import drainage as measure_drainage
from floor import drainage
from network_floor import smootherstep
from planet_cascade import YEAR, climate_rates, grade_constrained_path, local_runoff
from spawn_meanders import red_field


def cell_points(shape, width):
    return (np.column_stack(np.unravel_index(np.arange(np.prod(shape)), shape)) -
            (shape[0] - 1) / 2) * width


def receiving_water(nodes, shore_labels, wet_level, trunk_stage, stage, own):
    lower = (shore_labels[nodes] > 0) & (shore_labels[nodes] != own) & (wet_level[nodes] < stage - .08)
    reaches = trunk_stage[nodes] < stage - .12
    return lower | reaches


def fair_swale(terrain, height, reach, seed):
    """Relax the raster trace across its floodplain, holding rock and the mouth."""
    path = np.asarray(reach["path"])
    s = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    width = np.asarray(reach["half_water"])
    stage = np.asarray(reach["stage"])
    pitch = np.median(np.diff(s))
    margin = smootherstep(np.minimum(s, s[-1]-s)/130.)
    slope = abs(np.gradient(gaussian_filter1d(stage, 34/pitch), s))
    room = margin * (1 - smootherstep((slope - .008)/.04))
    smooth = gaussian_filter1d(path, 92/pitch, axis=0)
    segment = np.gradient(smooth, axis=0)
    normal = segment[:, ::-1] * np.array([1., -1.])
    normal /= np.maximum(np.linalg.norm(normal, axis=1)[:,None], 1e-5)
    meander = 37 * red_field(s, 480., seed) + 1.6*width*red_field(s, 82., seed+87)
    potential = smooth + normal * meander[:,None]
    old = (path / terrain.dx + (len(height)-1)/2).T
    new = (potential / terrain.dx + (len(height)-1)/2).T
    over = map_coordinates(height, new, order=1) - map_coordinates(height, old, order=1)
    wet = map_coordinates(terrain.water, new, order=0)
    clearance = np.asarray(reach["stage"]) - map_coordinates(terrain.floor, new, order=0)
    room *= (1-smootherstep((abs(over)-.22)/2.5)) * (clearance > .1) * ~wet
    return path + (potential-path) * room[:,None]


def deepen_spillway_pools(reaches):
    """Leave deeper and slightly wider beds below steep outlet drops."""
    for reach in reaches:
        if reach.get("srcLevel") is None:
            continue
        arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(reach["path"], axis=0), axis=1))]
        pitch = np.median(np.diff(arc))
        surface = gaussian_filter1d(reach["stage"], 9. / pitch)
        grade = np.maximum(-np.gradient(surface, arc), 0)
        upstream = np.interp(arc - 8, arc, grade)
        strength = smootherstep((np.maximum(grade, upstream) - .12) / .48)
        strength *= smootherstep((arc - 15) / 70) * smootherstep((arc[-1] - arc) / 42)
        reach["depth"] += 1.05 * strength
        reach["half_water"] *= 1. + .19 * strength


def relax_alluvial_spillways(terrain, ground, branches):
    """Let an outlet move laterally through alluvium while holding its junctions."""
    if not branches:
        return 0.
    joins = cKDTree(np.array([b["path"][-1] for b in branches]))
    movement = 0.
    for branch in branches:
        outlet = branch.get("outletId")
        if outlet is None or branch.get("parentRoute"):
            continue
        path = branch["path"]
        distance, _ = joins.query(path)
        move = fair_swale(terrain, ground, branch, 571 + outlet) - path
        move *= smootherstep((distance - 24.) / 105.)[:, None]
        branch["path"] = path + move
        movement = max(movement, float(np.linalg.norm(move, axis=1).max()))
    return movement


def local_trunk(terrain, surface, runoff, parent, review_half, *, prefer_headwaters=False, headwater=None,
                full_headwaters=False):
    """Find a sustained interior channel owned by the fine catchment."""
    h = gaussian_filter(surface, 22 / terrain.dx)
    _, flow, recv, order = drainage(terrain, h, unit_flux=runoff, fixed=np.flatnonzero(terrain.water))
    points = cell_points(h.shape, terrain.dx)
    ids = np.arange(h.size)
    lower = gaussian_filter(minimum_filter(h, size=2*round(840/terrain.dx)+1), 160/terrain.dx)
    above = (h-lower).ravel()
    interior = np.max(abs(points), axis=1) < review_half - 360.
    near_parent = np.zeros(h.size, dtype=bool)
    near_parent[parent] = True
    terminal = ids.copy()
    length = np.zeros(h.size)
    valley_length = np.zeros(h.size)
    rise = np.zeros(h.size)
    for node in order:
        dest = recv[node]
        if dest == node:
            continue
        if near_parent[node]:
            continue
        terminal[node] = terminal[dest]
        distance = np.linalg.norm(points[node] - points[dest])
        length[node] = length[dest] + distance
        if interior[node]:
            valley_length[node] = valley_length[dest] + distance * (above[node] < 55)
        rise[node] = max(rise[dest], float(h.flat[dest] - h.flat[node]))
    starts = np.flatnonzero(interior & (length > 3100.) & (above < 220.) & (rise < 2.8) &
                            (flow > .015 * YEAR) & ~terrain.water.ravel() &
                            ~terrain.lake.ravel()[terminal] & ~near_parent[terminal])
    if not starts.size and headwater is None:
        raise ValueError("No sustained surface route fits the local river conditions.")
    quality = (valley_length[starts] * np.minimum(flow[starts]/(.25*YEAR), 1.) *
               (1. + np.minimum(110., above[starts]) / 240.))
    alpine_runoff = None
    if prefer_headwaters:
        # Prefer the lowland river fed by the incised mountain itself.
        # Otherwise the longest eligible course can lie on a separate plain.
        alpine_runoff = (runoff.ravel() * smootherstep((above - 135.) / 180.) * terrain.dx**2)
        for node in order[::-1]:
            if recv[node] != node:
                alpine_runoff[recv[node]] += alpine_runoff[node]
        share = alpine_runoff[starts] / np.maximum(flow[starts], 1.)
        quality *= .08 + .92 * np.sqrt(np.clip(share, 0, 1))
    if headwater is None:
        start = int(starts[quality.argmax()])
    else:
        y, x = np.rint(np.asarray(headwater) / terrain.dx + (len(h) - 1) / 2).astype(int)
        if not (0 <= y < len(h) and 0 <= x < len(h)):
            raise ValueError("The shared headwater lies outside this domain.")
        start = int(y * len(h) + x)
        if length[start] < 100. or near_parent[start] or terrain.water.ravel()[start]:
            raise ValueError("The shared headwater does not lead to a local river.")
    reviewed_head = start
    if full_headwaters:
        # Walk back through the same receiver map to the last perennial
        # source. Stop at a lake or the imported network's own headwaters.
        width = len(h)
        wet = terrain.water.ravel()
        while True:
            y, x = divmod(start, width)
            row = np.arange(max(0, y-1), min(width, y+2))
            col = np.arange(max(0, x-1), min(width, x+2))
            neighbours = (row[:, None] * width + col).ravel()
            candidates = neighbours[(neighbours != start) & (recv[neighbours] == start) &
                                    (flow[neighbours] >= .015 * YEAR) & ~wet[neighbours] & ~near_parent[neighbours]]
            if not candidates.size:
                break
            start = int(candidates[np.argmax(flow[candidates])])
    route = [start]
    while route[-1] != recv[route[-1]]:
        route.append(int(recv[route[-1]]))
    return np.asarray(route), {"dischargeAtHeadM3s": float(flow[route[0]]/YEAR),
                              "dischargeAtExitM3s": float(flow[route[-1]]/YEAR),
                              "highlandDischargeAtHeadM3s": (float(alpine_runoff[route[0]]/YEAR)
                                                           if alpine_runoff is not None else None),
                              "maximumNativeRiseM": float(rise[route[0]]),
                              "headSouthEastM": points[route[0]].tolist(),
                              "reviewHeadSouthEastM": points[reviewed_head].tolist(),
                              "exitSouthEastM": points[route[-1]].tolist(),
                              "atOcean": bool(terrain.ocean.ravel()[route[-1]]),
                              "reviewValleyLengthM": float(valley_length[route[0]])}


def outlet_routes(terrain, surface, runoff, trunk, method, *, wet_season=False, parent=None, additional_parents=()):
    n, dx = len(surface), terrain.dx
    shape = surface.shape
    points = cell_points(shape, dx)
    dist, kt = cKDTree(trunk["path"]).query(points)
    stage = trunk["stage"]
    search_radius = trunk["half_water"][kt] * .60 + dx * .8
    # A low enough point on the trunk or another author-held lake is a
    # terminal condition for this reach, not an adjustable end elevation.
    is_trunk = dist < search_radius
    trunk_stage = np.where(is_trunk, stage[kt], np.inf)
    parents = [current for current in (parent, *additional_parents) if current is not None]
    parent_choice = np.full(len(points), -1, dtype=np.int32)
    parent_station = np.zeros(len(points), dtype=np.int32)
    for index, course in enumerate(parents):
        dist, kp = cKDTree(course["path"]).query(points)
        parent_stage = course["stage"][kp]
        closer_grade = ((dist < course["half_water"][kp] * .60 + dx * .8) &
                        (parent_stage < trunk_stage))
        trunk_stage[closer_grade] = parent_stage[closer_grade]
        parent_choice[closer_grade] = index
        parent_station[closer_grade] = kp[closer_grade]
    is_parent = parent_choice >= 0
    is_channel = is_trunk | is_parent
    routing = gaussian_filter(surface, 18. / dx).ravel()
    actual = terrain.level.ravel()
    wet = terrain.water.ravel()
    routing[wet] = actual[wet]
    routing[is_channel & ~wet] = trunk_stage[is_channel & ~wet]
    native, _, receiver, order = drainage(terrain, routing.reshape(shape))
    labels, count = label(terrain.lake, np.ones((3, 3)))
    labels = labels.ravel()
    rain, evaporation = climate_rates(terrain)
    # Fastscape accumulates a source density over physical cell area.
    # Terminate at the first water body so an upstream contribution is
    # passed to the next lake exactly once, along its selected outlet.
    entry_cells = np.flatnonzero(wet | is_channel)
    net_at_cell = np.where(terrain.lake, (rain - evaporation) / 1000., runoff)
    _, flux, _, _ = drainage(terrain, routing.reshape(shape), unit_flux=net_at_cell, fixed=entry_cells)
    budgets = np.bincount(labels, weights=flux / YEAR, minlength=count + 1)
    wet_budget = budgets
    if wet_season:
        seasonal_runoff = runoff + local_runoff(terrain, wet_season=True) - local_runoff(terrain)
        seasonal = np.where(terrain.lake, (1.3*rain - .87*evaporation) / 1000., seasonal_runoff)
        _, wet_flux, _, _ = drainage(terrain, routing.reshape(shape), unit_flux=seasonal, fixed=entry_cells)
        wet_budget = np.bincount(labels, weights=wet_flux/YEAR, minlength=count+1)
    rank = np.empty_like(order)
    rank[order] = np.arange(rank.size)
    result, records = [], []
    eligible = [(lake, np.flatnonzero(labels == lake)) for lake in range(1, count+1)]
    eligible = [(lake, cells, cells[np.argmin(rank[cells])]) for lake, cells in eligible if cells.size >= 12]
    eligible.sort(key=lambda item: (-actual[item[2]], -int(rank[item[2]])))
    basin_rank = np.full(count+1, rank.size, dtype=rank.dtype)
    for lake, _, source in eligible:
        basin_rank[lake] = rank[source]
    authored_ids = terrain.samples[..., 4].ravel()
    receiver_rank = basin_rank[labels]
    imported = np.zeros_like(budgets)
    season_imported = np.zeros_like(budgets)
    owner = np.full(len(points), -1, dtype=np.int32)
    owner_at = np.zeros(len(points), dtype=np.int32)
    owner_stage = np.full(len(points), np.inf)
    next_outlet = []
    # Sink labels are only assigned to authored water and stay unchanged.
    for lake, cells, source in eligible:
        top = float(actual[source])
        pos = points[cells].mean(axis=0)
        reaches = owner_stage < top - .12
        dry_routing = (~wet) & ~is_channel & (owner < 0)
        # The full-domain boundary belongs to the parent. Permit a lower
        # boundary terminal while retaining the domain exit in the record.
        terminal = (terrain.rim.ravel() & ~wet & (routing < top-.4)) | terrain.ocean.ravel()
        receiving = receiving_water(np.arange(points.shape[0]), labels, actual, trunk_stage, top, lake) | reaches
        # Separate pools of one authored lake can share their water level.
        # Only the downstream pool can receive this outlet's runoff.
        peer = ((labels > 0) & (actual == top) & (authored_ids == authored_ids[source]) &
                (receiver_rank < rank[source]))
        receiving = (receiving & (~wet | ((labels > 0) & (actual < top-.08)))) | peer
        allowed_end = receiving | terminal
        end_height = np.where((labels > 0) & (labels != lake), actual, trunk_stage)
        end_height = np.where(reaches, owner_stage, end_height)
        end_height = np.where(terminal & ~receiving, routing - .8, end_height)
        record = {"id": lake, "positionSouthEastM": pos.tolist(), "lakeStageM": top,
                  "nativeSillM": float(native[source]-top), "method": method, "connected": False}
        available = float(budgets[lake] + imported[lake])
        annual_overflow = max(available, 0.)
        flow = float(max(wet_budget[lake] + season_imported[lake], 0.))
        record.update(localNetM3s=float(budgets[lake]), upstreamM3s=float(imported[lake]),
                      overflowM3s=annual_overflow, renderedDischargeM3s=flow)
        route = np.empty(0, dtype=int)
        if method in ("native", "native-first"):
            path = [int(source)]
            while receiver[path[-1]] != path[-1]:
                path.append(int(receiver[path[-1]]))
                if allowed_end[path[-1]]:
                    break
                if (wet[path[-1]] and labels[path[-1]] != lake) or is_channel[path[-1]]:
                    break
                if owner[path[-1]] >= 0:
                    # This reach carries a higher stage. A second route
                    # cannot use the same channel in the opposite grade.
                    break
            route = np.asarray(path)
            record["method"] = "native"
        native_parent = len(route) >= 3 and is_parent[route[-1]] and not wet[route[-1]]
        if native_parent:
            approach = route[:-1]
            approach = approach[~wet[approach]]
            lowest = np.min(routing[approach], initial=np.inf)
            if end_height[route[-1]] > lowest + 1.8:
                record["nativeParentGradeConflictM"] = float(end_height[route[-1]] - lowest)
                allowed_end[route[-1]] = False
        if method != "native" and (len(route) < 3 or not allowed_end[route[-1]]):
            search = "regional" if method == "native-first" else method
            record["method"] = "regional fallback" if method == "native-first" else method
            gap = distance_transform_edt(~(labels == lake).reshape(shape), sampling=dx).ravel()
            if search == "regional":
                # A low-cost route follows the bed and tributary swales.
                # High ground becomes progressively more expensive to cut.
                cost_height = np.maximum(routing-top + .40, 0.)
                slope_penalty = .12 / max(dx, 1)
            else:
                # The close alternative favours a short link to the local
                # trunk. Do not let it cross out of the actual basin above W.
                cost_height = np.maximum(routing-top + .85, 0.)
                slope_penalty = .24 / max(dx, 1)
            cheap = (cost_height < 18.) | (labels == lake)
            radii = (5700., 11_600.) if search == "regional" else (3300.,)
            rejected = 0
            for max_radius in radii:
                accept = allowed_end.copy()
                route = np.empty(0, dtype=int)
                for _ in range(5):
                    accessible = (gap < max_radius) & cheap & (dry_routing | (labels == lake) | accept)
                    route = least_cut(shape, dx, source, routing, accept, accessible, cost_height, slope_penalty)
                    if search != "regional" or len(route) < 3:
                        break
                    dry = ~wet[route]
                    # Receiver levels cannot raise a prior dry reach.
                    low = np.min(routing[route[dry]], initial=np.inf) + 1.8
                    if end_height[route[-1]] <= low:
                        break
                    accept &= end_height <= low
                    rejected += 1
                if len(route) > 2 and accept[route[-1]]:
                    break
                route = np.empty(0, dtype=int)
            record["gradeRejectedDestinations"] = rejected
            record["outletSearchM"] = max_radius
        if len(route) < 3 or not allowed_end[route[-1]]:
            records.append(record)
            continue
        # Start at the last visit to the source water. Skirt excursions
        # which leave and re-enter the same connected lake add a false drop.
        route = route[np.flatnonzero(labels[route] == lake)[-1]:]
        stop = int(route[-1])
        dest_lake = labels[stop] > 0
        shared = int(owner[stop]) if reaches[stop] else -1
        joins_parent = bool(is_parent[stop] and not dest_lake and shared < 0)
        joins_trunk = bool(is_trunk[stop] and not dest_lake and shared < 0 and not joins_parent)
        parent_receiver = parents[parent_choice[stop]] if joins_parent else None
        dest_stage = float(end_height[stop]) if receiving[stop] else None
        reach = lake_reach(terrain, surface, route, flow, top, float(dest_stage) if dest_stage is not None else None)
        if not dest_lake:
            reach["destLevel"] = None
        path = fair_swale(terrain, surface, reach, 144 + lake)
        z = np.asarray(reach["stage"])
        if shared >= 0 or joins_parent or joins_trunk:
            if shared >= 0:
                endpoint = result[shared]["path"][owner_at[stop]]
            else:
                endpoint = (parent_receiver["path"][parent_station[stop]] if joins_parent
                            else trunk["path"][kt[stop]])
            correction = endpoint - path[-1]
            t = np.linspace(0., 1., len(path))
            weight = np.clip((t - .86)/.14, 0, 1)
            path += (weight*weight*(3-2*weight))[:,None]*correction
            reach["path"] = path.tolist()
        hc = np.maximum(routing[route] - top, 0)
        record.update(connected=True, outletCutM=float(hc.max()), routeLengthM=float(np.linalg.norm(np.diff(path, axis=0), axis=1).sum()),
                      destination="reach" if shared >= 0 else "lake" if dest_lake else
                      "parent river" if joins_parent else "trunk" if joins_trunk else "domain",
                      destinationLakeId=int(labels[stop]) if dest_lake else None,
                      terminalSouthEastM=path[-1].tolist(),
                      greatestDryStageIncreaseM=float(max(np.diff(z).max(initial=0), 0)))
        if dest_lake:
            imported[labels[stop]] += annual_overflow
            season_imported[labels[stop]] += flow
        if flow > 0:
            resolved = {**reach, "path": path, "stage": z,
                           "half_water": np.asarray(reach["half_water"]), "depth": np.asarray(reach["depth"]),
                           "outletId": lake, "q": np.full(len(path), flow),
                           "join": float(trunk["s"][kt[stop]]) if joins_trunk else None,
                           "trace": route}
            if joins_parent:
                inset = parent_receiver.get("parentInletCell")
                resolved.update(receiverParent=True, receiverStage=float(dest_stage), receiverParentInlet=inset)
                record["parentReceiverArcM"] = float(parent_receiver["s"][parent_station[stop]])
                if inset is not None:
                    record["parentReceiverInletCell"] = int(inset)
            if shared >= 0:
                resolved.update(receiverOutletId=result[shared]["outletId"], receiverStage=float(dest_stage))
                receiving_reach, start_at = shared, int(owner_at[stop])
                while receiving_reach >= 0:
                    active = result[receiving_reach]
                    active["q"][start_at:] += flow
                    active["half_water"][start_at:] = np.clip(
                        6.2 * np.maximum(active["q"][start_at:], .05)**.43, 3., 16.)
                    receiving_reach, start_at = next_outlet[receiving_reach]
                record["destinationOutletId"] = result[shared]["outletId"]
                downstream_lake = result[shared].get("receivingLakeId")
                if downstream_lake is not None:
                    imported[downstream_lake] += annual_overflow
                    season_imported[downstream_lake] += flow
            else:
                downstream_lake = int(labels[stop]) if dest_lake else None
            resolved["receivingLakeId"] = downstream_lake
            interior = route[(owner[route] < 0) & ~wet[route] & ~is_channel[route]]
            _, indices = cKDTree(path).query(points[interior])
            owner[interior] = len(result)
            owner_at[interior] = indices
            owner_stage[interior] = z[indices]
            result.append(resolved)
            next_outlet.append((shared, int(owner_at[stop])) if shared >= 0 else (-1, 0))
        records.append(record)
    return result, records


def merge_spill_feeders(terrain, feeders, spills):
    """Give a shared downstream reach to the outlet that owns its lake stage."""
    points = cell_points(terrain.base.shape, terrain.dx)
    overlap_maps = [({node: j for j, node in enumerate(spill["trace"])}, spill) for spill in spills]
    branches, merged = [], []
    for branch in feeders:
        trace = branch["trace"]
        candidate, pair = None, []
        for positions, spill in overlap_maps:
            shared = [(i, positions[node]) for i, node in enumerate(trace) if node in positions]
            if len(shared) > len(pair):
                candidate, pair = spill, shared
        if len(pair) >= 8 and pair[-1][1] - pair[0][1] >= 7:
            feeder_indices, spill_indices = np.asarray(pair).T
            a = cKDTree(branch["path"]).query(points[trace[feeder_indices]])[1]
            b = cKDTree(candidate["path"]).query(points[candidate["trace"][spill_indices]])[1]
        else:
            # The raster outlet and the feathered centreline can follow the
            # same valley at opposite sides of a cell boundary. Require a
            # sustained common course in the same downstream direction.
            a, b = [], []
            path = branch["path"]
            for _, spill in overlap_maps:
                distance, station = cKDTree(spill["path"]).query(path)
                inside = distance < 1.15 * terrain.dx
                runs = np.flatnonzero(np.diff(np.r_[False, inside, False])).reshape(-1, 2)
                for first, last in runs:
                    if last-first < max(18, len(a)) or station[last-1]-station[first] < 13:
                        continue
                    if abs(branch["stage"][first] - spill["stage"][station[first]]) > 1.25:
                        continue
                    a, b = np.arange(first, last), station[first:last]
                    candidate = spill
            if not len(a):
                branches.append(branch)
                continue
        # These are estimates for the same catchment. Additive merging
        # counts the overlapping source area twice.
        np.maximum.at(candidate["q"], b, branch["q"][a])
        candidate["q"] = np.maximum.accumulate(candidate["q"])
        candidate["half_water"] = np.clip(6.2 * np.maximum(.05, candidate["q"])**.43, 3., 16.)
        merged.append({"outletId": candidate["outletId"], "sharedCells": len(pair),
                       "sharedStations": len(a),
                       "sharedDischargeM3s": float(branch["q"][a[-1]])})
        # Keep a true incoming arm. If the feeder begins on the shared
        # reach it adds no independent centreline to the bed bake.
        if a[0] < 8:
            continue
        last = int(a[0]) + 1
        donor = {**branch, **{key: branch[key][:last].copy()
                             for key in ("path", "q", "half_water", "depth", "stage")}}
        stage = float(candidate["stage"][b[0]])
        taper = smootherstep(np.linspace(-5., 1., last))
        donor["path"] += taper[:, None] * (candidate["path"][b[0]] - donor["path"][-1])
        donor["stage"] = np.minimum.accumulate(donor["stage"] + taper * (stage - donor["stage"][-1]))
        donor.update(join=None, receiverOutletId=candidate["outletId"], receiverStage=stage)
        branches.append(donor)
    # Receivers must be graded before an incoming arm is anchored to them.
    direct = [branch for branch in branches if branch.get("receiverOutletId") is None]
    joining = [branch for branch in branches if branch.get("receiverOutletId") is not None]
    return [*direct, *spills, *joining], merged


def capture_minor_courses(trunk, branches, *, meet_at_banks=False):
    """End a lowland tributary at a compatible channel it encounters first."""
    wet = [b for b in branches if b.get("drawsWater", True)]
    for reach_id, branch in enumerate(wet, 1):
        branch["reachId"] = reach_id
    choices = sorted(wet, key=lambda b: -b["q"][-1])
    known = [(trunk, cKDTree(trunk["path"]))]
    captures = []
    contact = .87 if meet_at_banks else .66
    backwater = .68 if meet_at_banks else .36
    for branch in choices:
        path, water, width = (branch[k] for k in ("path", "stage", "half_water"))
        arc = np.r_[0, np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
        first, receiver, target = len(path), None, None
        if not branch.get("parentRoute"):
            for other, probe in known:
                distance, station = probe.query(path)
                stage = other["stage"][station]
                match = ((distance < contact * (width + other["half_water"][station]))
                         & (stage <= water + backwater) & (stage > water - 1.4)
                         & (arc > 65) & (arc < arc[-1] - 95))
                indices = np.flatnonzero(match[1:-1] & (match[2:] | match[:-2])) + 1
                if indices.size and indices[0] < first:
                    first, receiver = int(indices[0]), other
                    target = int(station[first])
        if receiver is not None:
            end = receiver["path"][target]
            level = float(receiver["stage"][target])
            smooth = smootherstep((arc[:first+1] - arc[first] + 88.) / 88.)
            for key in ("path", "stage", "half_water", "depth", "q"):
                branch[key] = branch[key][:first+1].copy()
            branch["path"] += smooth[:, None] * (end - branch["path"][-1])
            v = branch["stage"]
            branch["stage"] = np.minimum.accumulate(np.maximum(level, v + smooth*(level - v[-1])))
            branch.update(join=float(trunk["s"][target]) if receiver is trunk else None,
                          receiverOutletId=receiver.get("outletId"), receiverStage=level, destLevel=None,
                          receiverParent=bool(receiver.get("parentRoute")), receiverReachId=receiver.get("reachId"),
                          receiverParentInlet=receiver.get("parentInletCell"))
            captures.append({"outletId": branch.get("outletId"), "receiverOutletId": receiver.get("outletId"),
                             "reachId": branch["reachId"], "receiverReachId": receiver.get("reachId"),
                             "toTrunk": receiver is trunk, "removedLengthM": float(arc[-1]-arc[first]),
                             "southEastM": end.tolist(), "stageM": level})
        known.append((branch, cKDTree(branch["path"])))
    return captures


def connect_front(terrain, ground, trunk, branches, runoff, half):
    """Carry incised foothill drainage into a receiver or a depositional fan."""
    dx = terrain.dx
    points = cell_points(ground.shape, dx)
    smooth = gaussian_filter(ground, 48. / dx)
    known = [trunk, *branches]
    lines = np.concatenate([reach["path"] for reach in known])
    stages = np.concatenate([reach["stage"] for reach in known])
    separation, near = cKDTree(lines).query(points)
    _, on_trunk = cKDTree(trunk["path"]).query(points)
    height = smooth.ravel()
    above = height - trunk["stage"][on_trunk]
    info = {}
    _, _, incised, _, _ = measure_drainage(smooth, terrain.level, terrain.water, dx, diagnostics=info)
    receiver = info["receiver"].ravel()
    wet = terrain.water.ravel()
    rim = terrain.rim.ravel()
    flux = runoff.ravel().copy() * dx**2
    for i in info["downstream_first"][::-1]:
        if i != receiver[i]:
            flux[receiver[i]] += flux[i]
    front = (above >= 76) & (above < 135)
    visible = np.max(abs(points), axis=1) < half - 240.
    mouths = np.flatnonzero(front & (above[receiver] < 76) & incised.ravel() & visible)
    deposit = np.zeros_like(ground)
    covered = np.isfinite(height) & (separation < 1.35 * dx)
    target_stage = stages[near]
    target_position = lines[near]
    new_reaches, status = [], []
    regional_floor = None
    for start in mouths[np.argsort(flux[mouths])[::-1]]:
        route = [int(start)]
        while receiver[route[-1]] != route[-1] and not (wet[route[-1]] or covered[route[-1]]):
            route.append(int(receiver[route[-1]]))
        route = np.asarray(route)
        end = route[-1]
        q = float(flux[start] / YEAR)
        length = float(np.sum(np.linalg.norm(np.diff(points[route], axis=0), axis=1)))
        record = {"headSouthEastM": points[start].tolist(), "runoffM3s": q, "lengthM": length,
                  "end": "unresolved"}
        if length < max(60., dx*3) and covered[end]:
            record["end"] = "existing reach"
        elif covered[end] or wet[end]:
            target = float(terrain.level.ravel()[end] if wet[end] else target_stage[end])
            native_drop = height[start] - target
            # Where a flood path crosses a high rim it is not a wet grade.
            # Surface continuity takes precedence over the virtual spill.
            depth = np.max(height[route] - np.minimum.accumulate(height[route]), initial=0)
            if len(route) >= 3 and native_drop > 1 and depth < 6.:
                reach = lake_reach(terrain, ground, route, q, None, target)
                path = fair_swale(terrain, ground, reach, int(start))
                if not wet[end]:
                    t = smootherstep(np.linspace(-4, 1, len(path)))
                    path += t[:, None] * (target_position[end] - path[-1])
                    reach["destLevel"] = None
                    reach["receiverStage"] = target
                half_width = np.clip(6.2 * max(q, .00001)**.43, .72, 12.)
                perennial = bool(2*half_width >= 4.)
                reach.update(path=path, stage=np.asarray(reach["stage"]), q=np.full(len(path), q),
                             depth=np.full(len(path), .28 + .13*half_width),
                             half_water=np.full(len(path), half_width), drawsWater=perennial)
                new_reaches.append(reach)
                covered[route] = True
                _, branch_station = cKDTree(path).query(points[route])
                target_stage[route] = reach["stage"][branch_station]
                target_position[route] = path[branch_station]
                record["end"] = "lake" if wet[end] else "existing reach"
                record["surfaceFlow"] = "perennial" if perennial else "ephemeral"
        if record["end"] == "unresolved" and q < .07 and length >= 330:
            # Gravel loses competence as the confined rock channel opens.
            # The wedge begins at the first sustained grade break.
            position = np.clip(np.arange(len(route)) + round(140/dx), 0, len(route)-1)
            grade = (height[route] - height[route[position]]) / 140.
            apex = np.flatnonzero((grade < .025) & (above[route] > 6.) & (above[route] < 62.))
            earlier_fan = deposit.flat[route] > .12
            intervals = np.flatnonzero(np.diff(np.r_[False, earlier_fan, False])).reshape(-1, 2)
            span = (intervals[:, 1] - intervals[:, 0]).max(initial=0) * dx
            if span >= 48.:
                record.update(end="existing fan", fanCoverageM=float(span),
                              maximumFanThicknessM=float(deposit.flat[route].max()))
            for i in apex[::max(1, round(100/dx))]:
                if record["end"] != "unresolved" or i + 4 >= len(route):
                    break
                direction = points[route[min(i+10, len(route)-1)]]-points[route[i]]
                record["depositedM3"] = build_fan(terrain, ground, deposit, points[route[i]], direction, q)
                if record["depositedM3"] > 0:
                    record["end"] = "fan"
        if record["end"] == "unresolved" and q < .008 and length >= 330 and len(route) > 12:
            if regional_floor is None:
                regional_floor = gaussian_filter(minimum_filter(smooth, size=2*round(850/dx)+1), 225/dx).ravel()
            local_relief = height[route] - regional_floor[route]
            recovery = height[route] - np.minimum.accumulate(height[route])
            blocked = np.flatnonzero(recovery > 2.5)
            limit = int(blocked[0]) if blocked.size else len(route) - 1
            eligible = (np.arange(len(route)) >= 5) & (np.arange(len(route)) < limit)
            eligible &= (grade < .045) & ((local_relief < 62.) | (blocked.size > 0))
            for i in np.flatnonzero(eligible)[::max(1, round(48/dx))]:
                direction = points[route[min(i+8, limit)]] - points[route[i]]
                volume = build_fan(terrain, ground, deposit, points[route[i]], direction, q,
                                   extent_scale=float(np.clip((q/.020)**.32, .31, .70)))
                if volume > 0:
                    record.update(end="fan", depositedM3=volume, localReliefM=float(local_relief[i]),
                                  retainedBySill=bool(blocked.size))
                    break
        if record["end"] == "unresolved" and rim[end]:
            record["end"] = "outside local domain"
        status.append(record)
    return ground + deposit, new_reaches, status


def build_fan(terrain, ground, deposit, apex, direction, flow, *, extent_scale=1.):
    dx = terrain.dx
    centre = (np.rint(apex / dx) + (len(ground)-1)//2).astype(int)
    radius = int(np.ceil(570*extent_scale/dx))
    extent = tuple(slice(max(0, i-radius), min(len(ground), i+radius+1)) for i in centre)
    yy, xx = np.indices(ground[extent].shape)
    direction = direction / max(np.linalg.norm(direction), 1.)
    y = (yy + extent[0].start - centre[0]) * dx
    x = (xx + extent[1].start - centre[1]) * dx
    down = y*direction[0] + x*direction[1]
    normal = abs(x*direction[0] - y*direction[1])
    down /= extent_scale
    normal /= extent_scale
    t = np.maximum(down, 0)
    spread = smootherstep((down + 60) / 130) * (1-smootherstep((down - 90)/370))
    spread *= 1-smootherstep(normal / (44 + .41*t))
    thickness = 1.2 + 3.0 * np.sqrt(flow / .07)
    level = ground[tuple(centre)] + thickness - .009 * t
    height = np.minimum(spread * thickness, np.maximum(level - ground[extent], 0))
    height[~terrain.active[extent]] = 0
    old = deposit[extent]
    addition = np.maximum(height - old, 0)
    old += addition
    return float(addition.sum() * dx**2)


def aggrade_backwaters(terrain, ground, reaches, *, transport_distance=0., gradual_shores=False,
                       seed_overbank=False):
    """Fill the alluvial basins whose receiving sill traps sediment upstream."""
    dx = terrain.dx
    target = np.full(ground.shape, -np.inf)
    bank_freeboard = .85
    for reach in reaches:
        if reach.get("drawsWater") is False:
            continue
        path = reach["path"]
        rc = np.rint(path/dx + (len(ground)-1)/2).astype(np.intp).T
        np.clip(rc, 0, len(ground)-1, out=rc)
        level = reach["stage"]
        arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
        grade = np.abs(np.gradient(gaussian_filter1d(level, max(1, 65/np.median(np.diff(arc)))), arc))
        at = tuple(rc)
        # An upstream pocket below a nearly level downstream control can
        # store alluvium. A steep reach has transport capacity of its own.
        backed_up = (level - ground[at] > 1.3) & (grade < .0015) & terrain.active[at]
        np.maximum.at(target, tuple(rc[:, backed_up]), level[backed_up] + bank_freeboard)
        anchored = any(reach.get(key) is not None for key in ("receiverStage", "join", "destLevel"))
        if seed_overbank and anchored:
            # A fixed receiving level backs up across low banks as well as
            # along the channel. Accrete the connected floor of that basin.
            normal = reach.get("normal")
            if normal is None:
                tangent = np.gradient(path, axis=0)
                tangent /= np.maximum(np.linalg.norm(tangent, axis=1, keepdims=True), 1e-9)
                normal = np.column_stack((tangent[:, 1], -tangent[:, 0]))
            for side in (-1., 1.):
                for extra in (0., 16., 40.):
                    points = path + (side * (reach["half_water"] + extra))[:, None] * normal
                    rc = np.rint(points/dx + (len(ground)-1)/2).astype(np.intp).T
                    np.clip(rc, 0, len(ground)-1, out=rc)
                    at = tuple(rc)
                    low = (ground[at] < level + .38) & (grade < .0015) & terrain.active[at]
                    np.maximum.at(target, tuple(rc[:, low]), level[low] + bank_freeboard)
    fill = ground.copy()
    count = 0
    wet = terrain.water | terrain.rim
    boundary = distance_transform_edt(~terrain.rim, sampling=dx) <= dx
    shore_weight = (smootherstep(distance_transform_edt(~terrain.water, sampling=dx) / 240)
                    if gradual_shores and terrain.water.any() else None)
    seed_cells = np.isfinite(target)
    starts = np.flatnonzero(seed_cells)
    if not starts.size:
        return fill, {"basins": 0, "volumeM3": 0., "maxDepthM": 0.}
    # Group related seeds with the same downstream stage. Filling one
    # component cannot spill over a divide or reach any authored wet cells.
    stage_band = np.floor(target.flat[starts] / .75).astype(int)
    for band in np.unique(stage_band):
        sources = starts[stage_band == band]
        level = float(np.median(target.flat[sources]))
        mask = (ground < level + .8) & ~wet
        graph, _ = label(mask)
        if transport_distance:
            seed = np.zeros_like(mask)
            seed.flat[sources] = True
            travel = distance_transform_edt(~seed, sampling=dx)
        bodies, density = np.unique(graph.flat[sources], return_counts=True)
        for basin in bodies[(bodies != 0) & (density >= max(3, round(65/dx)))]:
            area = graph == basin
            if (area & boundary).any():
                continue
            # Round only the top metre of the deposit, where the flat floor
            # joins the surrounding land. Containment comes from the ground.
            depth = level - ground[area]
            weight = smootherstep((depth + .8) / 1.6)
            if transport_distance:
                runout = np.maximum(travel[area] - 95, 0)
                weight *= np.exp(-(runout / transport_distance)**2)
            if shore_weight is not None:
                weight *= shore_weight[area]
            deposit = np.maximum(depth, 0.) * weight
            fill[area] = np.maximum(fill[area], ground[area] + deposit)
            count += 1
    thickness = fill - ground
    return fill, {"basins": count, "volumeM3": float(thickness.sum()*dx**2),
                  "maxDepthM": float(thickness.max()), "areaKm2": float((thickness > .15).sum()*dx**2/1e6)}


def lower_confluence(terrain, ground, trunk, reach, conflicted_stage, cut_limit=None):
    """Look for a lower join when the previous route dipped beneath its receiver."""
    dx = terrain.dx
    n = len(ground)
    points = cell_points(ground.shape, dx)
    h = gaussian_filter(ground, 14/dx).ravel()
    dist, station = cKDTree(trunk["path"]).query(points)
    start_point = reach["path"][0]
    start_index = np.rint(start_point/dx + (n-1)/2).astype(int)
    start = np.ravel_multi_index(start_index, ground.shape)
    source_level = float(h[start] - .45)
    limit = min(source_level - .35, conflicted_stage)
    end_level = trunk["stage"][station]
    ends = (dist < dx * .73) & (end_level < limit)
    candidate = (np.linalg.norm(points - start_point, axis=1) < 6500.) & ~terrain.water.ravel()
    penalty = np.maximum(h - source_level, 0.)
    portable = ((dist > .73*dx) | ends) & (penalty < 8.) & candidate
    if cut_limit is None:
        route = least_cut(ground.shape, dx, start, h, ends, portable, penalty, .45/dx)
    else:
        # A reachable low mouth is insufficient when the approach has a
        # dry crest or a low pocket that renders the upstream grade invalid.
        outlets = np.flatnonzero(ends & portable)
        if not outlets.size:
            return None
        height = h.reshape(ground.shape)
        source = tuple(start_index)
        dest = np.unravel_index(outlets[0], ground.shape)
        try:
            route = grade_constrained_path(height, portable.reshape(ground.shape), source, dest, dx,
                                           cut_limit, extra_outlets=outlets[1:], outlet_levels=end_level,
                                           inlet_level=source_level, bank_offset=8.)
        except ValueError:
            return None
    if len(route) < 3:
        return None
    end = int(route[-1])
    target = float(end_level[end])
    if target > np.min(h[route]) + .95:
        return None
    flow = float(reach["q"][-1])
    result = lake_reach(terrain, ground, route, flow, None, target)
    path = fair_swale(terrain, ground, result, int(start))
    move = trunk["path"][station[end]] - path[-1]
    tail = smootherstep(np.linspace(-9., 1., len(path)))
    path += tail[:,None] * move
    if cut_limit is not None:
        bank = map_coordinates(ground, (path / dx + (n - 1) / 2).T, order=1)
        if np.max(bank - np.asarray(result["stage"])) > cut_limit:
            return None
    result.update(path=path, stage=np.asarray(result["stage"]), destLevel=None,
                  half_water=np.asarray(result["half_water"]), depth=np.asarray(result["depth"]),
                  q=np.linspace(reach["q"][0], flow, len(path)), join=float(trunk["s"][station[end]]))
    return result


def least_cut(shape, dx, start, height, lower, allowed, excavation, uphill_cost):
    nodes = np.column_stack(np.nonzero(allowed.reshape(shape)))
    ix = np.full(shape, -1, dtype=np.int32)
    ix[tuple(nodes.T)] = np.arange(len(nodes))
    ids = np.ravel_multi_index(nodes.T, shape)
    a_list, b_list, costs = [], [], []
    for dy, de in ((-1,-1), (-1,0), (-1,1), (0,-1), (0,1), (1,-1), (1,0), (1,1)):
        to = np.clip(nodes + [dy,de], 0, shape[0]-1)
        b = ix[tuple(to.T)]
        a = np.flatnonzero((b >= 0) & (b != np.arange(len(b))))
        b = b[a]
        uphill = np.maximum(height[ids[b]] - height[ids[a]], 0.)
        deep = excavation[ids[b]]
        a_list.append(a)
        b_list.append(b)
        costs.append(np.hypot(dy,de) * (1. + .4 * deep + .12 * deep**2) + uphill_cost*uphill**2)
    graph = coo_matrix((np.concatenate(costs), (np.concatenate(a_list), np.concatenate(b_list))),
                       shape=(len(ids), len(ids))).tocsr()
    source = ix.ravel()[start]
    if source < 0 or not np.any(lower[ids]):
        return np.empty(0, dtype=int)
    cost, parent = dijkstra(graph, indices=source, return_predecessors=True)
    ends = np.flatnonzero(lower[ids] & np.isfinite(cost))
    if not ends.size:
        return np.empty(0, dtype=int)
    result = [int(ends[np.argmin(cost[ends])])]
    while result[-1] != source:
        result.append(int(parent[result[-1]]))
    return ids[result[::-1]]
