"""Canonical valley bakes with a continuous floodplain and a shared wet-bed field."""
import argparse
from copy import copy
import hashlib
import json
from pathlib import Path
import time

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.ndimage import distance_transform_edt, gaussian_filter, gaussian_filter1d, label, map_coordinates, maximum_filter1d
from scipy.ndimage import minimum_filter, spline_filter
from scipy.optimize import isotonic_regression
from scipy.signal import lfilter
from scipy.spatial import cKDTree

from climate_landforms import captured_gullies
from compare import render_asset
from floor import drainage, outlet_protection
from floor_review import read_run
from forcing import Forcing
from network_floor import migrating_bends, route_network, smootherstep
from planet_cascade import centre_line, find_corridor, hand_inflow, local_runoff, main_reach, planar, route_case, YEAR
from run import IrregularFastscape, Terrain
from spawn_meanders import (alluvial_bends, continuous_bends, howard_knutson, kinoshita, migration_landforms,
                            red_field, source_curvature)
from spawn_massif import refine_massif
from spawn_reference import ground_cameras
from spawn_water import (aggrade_backwaters, capture_minor_courses, connect_front, deepen_spillway_pools, local_trunk,
                         lower_confluence, merge_spill_feeders, outlet_routes, relax_alluvial_spillways)


def terrain_coordinates(terrain, points):
    return (points / terrain.dx + (len(terrain.base) - 1) / 2).T


def sample_field(terrain, field, points, order=1):
    return map_coordinates(field, terrain_coordinates(terrain, points), order=order, mode="nearest")


def authored_water_at(terrain, position):
    centre = (len(terrain.base) - 1) // 2
    nearest = tuple(np.clip(centre + np.rint(position-centre), 0, len(terrain.base) - 1).astype(np.intp))
    return terrain.water[nearest], terrain.level[nearest]


def normalized_directions(path):
    tangent = np.gradient(path, axis=0)
    norm = np.maximum(np.linalg.norm(tangent, axis=1, keepdims=True), 1e-12)
    tangent /= norm
    return np.column_stack((tangent[:, 1], -tangent[:, 0]))


def seat_valley_course(terrain, source, line, s, mask, shore_distance):
    """Follow a continuous low cross-section of the surveyed valley."""
    interval = 48.
    along = np.r_[np.arange(0., s[-1], interval), s[-1]]
    axis = np.column_stack([np.interp(along, s, component) for component in line.T])
    lateral = np.arange(-144., 145., 12.)
    normal = normalized_directions(axis)
    choices = axis[:, None, :] + lateral[None, :, None] * normal[:, None, :]
    coarse = gaussian_filter(source, 35. / terrain.dx)
    heights = sample_field(terrain, coarse, choices.reshape(-1, 2)).reshape(choices.shape[:2])
    shore = sample_field(terrain, shore_distance, choices.reshape(-1, 2)).reshape(heights.shape)
    middle = len(lateral) // 2
    max_offset = 144. * np.interp(along, s, mask)
    local_cost = heights - heights[:, middle, None] + 1.8 * (lateral / 73.)**2
    local_cost[(abs(lateral) > max_offset[:, None]) | (shore < 58.)] = np.inf
    local_cost[:, middle] = 0.

    # A large offset change over one station usually cuts across a spur.
    # Favour the same valley floor and charge extra for an uphill segment.
    crossing = (np.subtract.outer(lateral, lateral) / 16.)**2
    previous = np.empty(heights.shape, dtype=np.intp)
    cost = local_cost[0]
    for i in range(1, len(along)):
        rise = np.maximum(heights[i, None, :] - heights[i-1, :, None], 0.)
        total = cost[:, None] + crossing + 2.5 * rise
        previous[i] = np.argmin(total, axis=0)
        cost = local_cost[i] + total[previous[i], np.arange(len(lateral))]
    index = np.empty(len(along), dtype=np.intp)
    index[-1] = middle
    for i in range(len(along) - 1, 0, -1):
        index[i-1] = previous[i, index[i]]
    offset = np.interp(s, along, lateral[index])
    smooth = gaussian_filter1d(offset, 47. / np.median(np.diff(s)), mode="nearest")
    return line + (smooth * mask)[:, None] * normalized_directions(line)


def confine_bends(terrain, source, axis, normal, offset, s):
    """Stop the migrating channel where its path crosses a high bank."""
    reference = gaussian_filter(source, 29. / terrain.dx)
    bed = sample_field(terrain, reference, axis)
    span = abs(offset)
    fractions = np.linspace(0., 1., 9)
    swept = axis[:, None, :] + (offset[:, None] * fractions[None, :])[:, :, None] * normal[:, None, :]
    height = sample_field(terrain, reference, swept.reshape(-1, 2)).reshape(swept.shape[:2])
    rise = np.maximum.accumulate(height - bed[:, None], axis=1)
    budget = 1.6 + .032 * (span[:, None] * fractions)
    available = 1. - smootherstep((rise - budget) / 2.2)
    permitted = np.trapezoid(np.minimum.accumulate(available, axis=1), fractions, axis=1)
    strength = gaussian_filter1d(permitted, 23. / np.median(np.diff(s)), mode="nearest")
    return offset * np.minimum(np.sqrt(permitted), strength)


def retreat_banks(line, normal, ds, bankfull, room, rock, bias, envelope):
    """Evolve bends with a slowly varying downstream response and bank strength."""
    width = gaussian_filter1d(bankfull, 165. / ds)
    susceptibility = np.clip((rock - .60) / .57, .16, 1.)
    limit = (1.25 + 1.8 * susceptibility) * width * room
    offset = .34 * limit * gaussian_filter1d(bias, 43. / ds)
    resistance = 1.2 - .47 * susceptibility + .17 * abs(bias)
    for _ in range(131):
        velocity = np.gradient(line + offset[:, None] * normal, ds, axis=0)
        acceleration = np.gradient(velocity, ds, axis=0)
        bend = np.einsum("ij,ij->i", acceleration, normal) / np.maximum(np.sum(velocity**2, axis=1), .35)
        bend = gaussian_filter1d(bend, 76. / ds)
        response = []
        for memory in (150., 325., 610.):
            a = np.exp(-ds / memory)
            response.append(lfilter([1. - a], [1., -a], bend))
        mass = smootherstep((width - 21.) / 18.)
        migration = (1.7 * (1 - mass) * response[0] + 1.65 * mass * response[1]
                     + .44 * mass * response[2] - resistance * bend)
        drift = (.24 + .72 * susceptibility) * bias
        change = np.clip(migration * width**2 * .8 + drift, -3.8, 3.8)
        offset += change * envelope * (1. - np.clip(abs(offset) / np.maximum(limit, .01), 0, 1)**2)
    return gaussian_filter1d(offset, 69. / ds) * envelope


def stations(terrain, source, guide, flow, kind, measured=None, evolution=None, *,
             bankfull_ratio=1., lateral_migration=1., bend_span=10.2, upstream_skew=0., joining=False,
             complete_headwaters=False, protect_course=False, survey_valley=False, bend_maturity=0.,
             continuous_meanders=False, bend_reach_variation=0., seat_in_valley=False, keep_bends_on_floor=False):
    """Fit the channel in physical metres while holding the parent ports."""
    pitch = terrain.dx
    traced = (np.column_stack(np.unravel_index(guide, source.shape)) - (len(source) - 1) / 2) * pitch
    arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(traced, axis=0), axis=1))]
    sampling = 4. if kind in ("kinoshita", "belted", "alluvial", "howard", "observed") else 8.
    s = np.linspace(0, arc[-1], int(np.ceil(arc[-1] / sampling)) + 1)
    ds = s[1] - s[0]
    traced = np.column_stack([np.interp(s, arc, axis) for axis in traced.T])
    mask = smootherstep(np.minimum(s, s[-1] - s) / 590.)
    discharge = flow.ravel()[guide]
    if joining:
        discharge[-1] = discharge[-2]
    accumulated = np.interp(s, arc, discharge)
    max_move = distance_transform_edt(~terrain.lake, sampling=pitch)
    allowance = np.maximum(0., sample_field(terrain, max_move, traced) - 52.)
    fair = gaussian_filter1d(traced, (64. if protect_course else 205.) / ds, axis=0, mode="nearest")
    movement = fair - traced
    influence = np.minimum(mask, allowance / np.maximum(np.linalg.norm(movement, axis=1), 1.))
    line = traced + influence[:, None] * movement
    if seat_in_valley and not protect_course:
        line = seat_valley_course(terrain, source, line, s, mask, max_move)
    normal = normalized_directions(line)
    reference = gaussian_filter(source, 71 / pitch)
    rock = np.clip(sample_field(terrain, terrain.erodibility, line), .58, 1.31)
    old_bed = sample_field(terrain, reference, line)
    q = np.maximum(accumulated / YEAR, 0.)
    bankfull = (11.3 * (np.maximum(q, .07) * bankfull_ratio) ** .44) * np.clip(.86 + .42 * rock, .80, 1.31)
    wall_m = np.column_stack([sample_field(terrain, reference, line + side * 224 * normal) for side in (-1, 1)])
    bank_bias = np.tanh((wall_m[:, 0] - wall_m[:, 1]) / 10)
    room = np.exp(-np.maximum(np.min(wall_m, axis=1) - old_bed - 12, 0) / 33)
    topography = smootherstep((.044 + np.gradient(gaussian_filter1d(old_bed, 110/ds), s)) / .034)
    if kind in ("kinoshita", "belted", "alluvial"):
        if kind == "alluvial":
            if continuous_meanders:
                bend = continuous_bends(s, bankfull, room * topography, mask, bank_bias,
                                        bend_span=bend_span, upstream_skew=upstream_skew,
                                        reach_variation=bend_reach_variation)
            else:
                bend = alluvial_bends(s, bankfull, room * topography, mask, bank_bias,
                                      bend_span=bend_span, upstream_skew=upstream_skew, maturity_bias=bend_maturity)
        else:
            bend = kinoshita(s, bankfull, room * topography, mask)
        if kind in ("belted", "alluvial"):
            # Older large bends give the floodplain an asymmetric belt.
            # The local bed only moves through its low, erodible side.
            open_floor = room * topography
            fabric = red_field(s, 880., 629) + .55 * bank_bias
            wandering = gaussian_filter1d(fabric, 172. / ds, mode="nearest")
            amplitude = 1.6 if continuous_meanders else 3.7
            shift = amplitude * bankfull * wandering * open_floor
            height = sample_field(terrain, reference, line + shift[:, None] * normal) - old_bed
            bend += shift * (1 - smootherstep((abs(height) - 1.8) / 6.)) * mask
    elif kind == "observed":
        bend = source_curvature(s, bankfull, room * topography, mask, measured)
    elif kind == "howard":
        line, cutoffs, history = howard_knutson(line, s, bankfull, allowance, room * topography, bank_bias, mask)
        if evolution is not None:
            evolution.update(cutoffs=cutoffs, history=history)
        bend = np.zeros_like(s)
    elif kind == "migration":
        bend = migrating_bends(line, normal, ds, bank_bias, room * topography, mask, float(np.median(bankfull)))
    elif kind == "retreat":
        far = [sample_field(terrain, reference, line + side * 540 * normal) for side in (-1, 1)]
        resistance = gaussian_filter1d(np.tanh((far[0] - far[1]) / 38), 120 / ds)
        bend = retreat_banks(line, normal, ds, bankfull, room, rock, .64 * bank_bias + .36 * resistance,
                             mask * topography)
    elif kind == "swept":
        away = np.column_stack([sample_field(terrain, reference, line + side * 670 * normal)
                                for side in (-1, 1)])
        far_relief = gaussian_filter1d(np.max(away, axis=1) - old_bed, 185 / ds)
        crossfall = gaussian_filter1d(away[:, 1] - away[:, 0], 210 / ds)
        rock_gradient = gaussian_filter1d(rock, 180 / ds) - gaussian_filter1d(rock, 760 / ds)
        channel_scale = 13.0 + 16 * np.tanh(crossfall / 22) + 57 * rock_gradient
        wave_length = np.clip(channel_scale, 7.0, 31.0) * bankfull
        phase = 2 * np.pi * np.cumsum(ds / wave_length)
        migration_space = np.exp(-np.maximum(far_relief - 26, 0) / 48)
        amplitude = bankfull * topography * room * (.54 + 2.1 * migration_space)
        asymmetric = np.tanh((bank_bias + .6 * np.tanh(crossfall / 22)) * 3)
        bend = gaussian_filter1d((amplitude * (np.sin(phase) + .24 * asymmetric * np.sin(2 * phase))
                                  + bankfull * asymmetric * .67) * mask, 27 / ds)
    else:
        bend = np.zeros_like(s)
    # The authored lake's protection includes dry shore cells. Pinning the
    # stage after crossing the rim would put an invisible dam in the bed.
    shore_clearance = sample_field(terrain, max_move, line)
    bend = np.clip(lateral_migration * bend, -np.maximum(shore_clearance - 44, 0),
                   np.maximum(shore_clearance - 44, 0))
    if keep_bends_on_floor and not protect_course:
        bend = confine_bends(terrain, source, line, normal, bend, s)
    line += (bend * mask)[:, None] * normal
    line[[0, -1]] = traced[[0, -1]]
    # Place fewer controls than bed samples. The spline has a continuous
    # tangent through former 45-degree raster corners.
    control_pitch = 12. if sampling < 5 else 48.
    order = np.unique(np.r_[np.arange(0, len(s), max(2, round(control_pitch/ds))), len(s)-1])
    line = CubicSpline(s[order], line[order], axis=0)(s)
    if protect_course:
        # Keep the shape edit inside the surveyed valley. Cutting around a
        # meander control can otherwise undo the excavation-limited routing.
        # Height alone cannot identify the corridor on a flat floodplain.
        height = gaussian_filter(source, 22/pitch)
        change = abs(sample_field(terrain, height, line) - sample_field(terrain, height, traced))
        shift = line - traced
        limit = .9 * pitch
        migration = limit / np.hypot(limit, np.linalg.norm(shift, axis=1))
        line = traced + (migration * (1 - smootherstep((change - .6) / 1.85)))[:, None] * shift
    normal = normalized_directions(line)
    coarse_bed = sample_field(terrain, gaussian_filter(source, 23 / pitch), line)
    local_bed = gaussian_filter1d(coarse_bed, 135 / ds, mode="nearest") - 1.25
    profile = isotonic_regression(local_bed + .00015*s, increasing=False).x - .00015*s
    profile = gaussian_filter1d(profile, 25 / ds, mode="nearest")
    profile -= .000012 * s
    rock = sample_field(terrain, terrain.erodibility, line)
    old_room = wall_m - profile[:, None]
    # Quiet reaches occupy a wide floodplain, while harder bedrock or higher
    # cross-valley confinement holds the river in a narrower section.
    shoulder_width = (187 + 155 * room[:, None]) * np.clip(rock[:, None], .66, 1.14) * np.clip(
        (22 / (16 + np.maximum(old_room, 0)))**.25, .49, 1.21)
    if complete_headwaters:
        # Gravel can leave a narrow strip beside a confined headwater.
        # Overbank sediment builds the broad floor farther downstream.
        activity = smootherstep((q - .035) / .49) * topography
        shoulder_width *= (.25 + .75 * np.sqrt(activity))[:, None]
    if survey_valley:
        # Survey the first low terrace or valley wall on each side. Broad
        # plains have a wider depositional belt, while gorge widths remain
        # set by the local rock and grade.
        offsets = np.arange(32., 1281., 32.)
        widths = []
        for side in (-1., 1.):
            section = line[:, None, :] + side * normal[:, None, :] * offsets[None, :, None]
            height = sample_field(terrain, reference, section.reshape(-1, 2)).reshape(section.shape[:2])
            rise = height - coarse_bed[:, None]
            edge = np.sum(np.cumprod(rise < 11., axis=1), axis=1)
            spans = 32. * (.5 + edge)
            widths.append(gaussian_filter1d(spans, 165. / ds, mode="nearest"))
        survey = np.clip(.85 * np.column_stack(widths), 50., 850.)
        alluvial = (topography * smootherstep((q - .06) / .55))[:, None]
        shoulder_width += alluvial * np.maximum(survey - shoulder_width, 0.)
    curvature = -np.einsum("ij,ij->i", np.gradient(line, ds, axis=0), np.gradient(normal, ds, axis=0))
    bend_rate = abs(curvature)
    half_width = bankfull * .54 * np.clip(.91 + .13 * bank_bias + 8.5 * bend_rate, .67, 1.52)
    depth = np.clip(1.65 + .024 * half_width + 26 * bend_rate, 1.55, 3.25)
    stations_profile = {
        "path": line, "normal": normal, "stage": profile, "q": q, "s": s, "width": shoulder_width,
        "half_water": half_width, "depth": depth, "bank": np.clip(old_room, 13., 106.),
        "terrace": smootherstep((rock - .95) / .25), "grade": -np.gradient(profile, s),
        "curvature": gaussian_filter1d(curvature, 13/ds),
    }
    if complete_headwaters:
        stations_profile["floodplainActivity"] = activity
    return stations_profile


def project(points, path, tree):
    """Project onto continuous segments, then interpolate physical station fields."""
    _, vertex = tree.query(points)
    distance = np.full(vertex.shape, np.inf)
    station = np.zeros_like(distance)
    for shift in (-1, 0):
        i = np.clip(vertex + shift, 0, len(path) - 2)
        vector = path[i + 1] - path[i]
        relative = points - path[i]
        t = np.clip(np.sum(relative * vector, axis=1) / np.maximum(np.sum(vector**2, axis=1), 1e-9), 0, 1)
        square = np.sum((relative - vector * t[:, None])**2, axis=1)
        station = np.where(square < distance, i + t, station)
        distance = np.minimum(distance, square)
    return np.sqrt(distance), station


def feeders(terrain, source, graph, guide, trunk, minimum_flow, *, owned=None):
    """Fit tributary mouths to the exact stage and position of their trunk."""
    size = len(source)
    pitch = terrain.dx
    trunk_cells = np.full(source.size, -1, dtype=np.int32)
    trunk_cells[guide] = np.arange(len(guide))
    arc_m = np.r_[0., np.cumsum(graph.edge_length[guide[:-1]])]
    discharge = graph.discharge / YEAR
    eligible = graph.channel & (discharge >= minimum_flow) & (trunk_cells < 0)
    if owned is not None:
        eligible[owned] = False
    sources = np.flatnonzero(eligible)
    upstream = {}
    mouths = []
    for node in sources:
        out = graph.receiver[node]
        if trunk_cells[out] >= 0:
            mouths.append(node)
        if out not in upstream or discharge[upstream[out]] < discharge[node]:
            upstream[out] = node
    rough = gaussian_filter(source, 21 / pitch)
    branches = []
    for mouth in sorted(mouths, key=lambda i: -discharge[i]):
        outlet = graph.receiver[mouth]
        join_s = arc_m[trunk_cells[outlet]]
        if min(join_s, arc_m[-1] - join_s) < 190:
            continue
        chain = [outlet, mouth]
        while chain[-1] in upstream:
            chain.append(upstream[chain[-1]])
        chain = np.asarray(chain[::-1])
        length = graph.edge_length[chain[:-1]].sum()
        if length < 410:
            continue
        traced = (np.column_stack(np.unravel_index(chain, source.shape)) - (size - 1) / 2) * pitch
        s = np.r_[0., np.cumsum(np.linalg.norm(np.diff(traced, axis=0), axis=1))]
        sample = np.linspace(0, s[-1], int(np.ceil(s[-1] / 5)) + 1)
        ds = sample[1] - sample[0]
        position = np.column_stack([np.interp(sample, s, t) for t in traced.T])
        position = gaussian_filter1d(position, 41 / ds, axis=0, mode="nearest")
        exact_join = np.array([np.interp(join_s, trunk["s"], axis) for axis in trunk["path"].T])
        is_near = 1 - smootherstep((sample[-1] - sample) / 260.)
        position += is_near[:, None] * (exact_join - position[-1])
        finish = np.interp(join_s, trunk["s"], trunk["stage"])
        native = gaussian_filter1d(sample_field(terrain, rough, position), 34 / ds)
        if abs(native[-1] - finish) > 29:
            continue
        taper = 1 - smootherstep((sample[-1] - sample) / 135.)
        stage = (native - 1.) * (1 - taper) + finish * taper
        grade = .00018 * (sample[-1] - sample)
        stage = isotonic_regression(np.maximum(stage - grade, finish), increasing=False).x + grade
        inflow = discharge[chain]
        # The last sample belongs to the receiving trunk. Its discharge
        # already includes this tributary and other upstream water.
        inflow[-1] = inflow[-2]
        q = np.interp(sample, s, inflow)
        half_w = np.clip(5.3 * q**.43, 1.8, 17.)
        depth = np.clip(.7 + .065 * half_w, .76, 2.4)
        shore = sample_field(terrain, terrain.lake.astype(float), position, order=0)
        clearance = sample_field(terrain, terrain.floor, position, order=0)
        if np.any(shore > 0) or np.any(stage < clearance + .06):
            continue
        branches.append({"path": position, "stage": stage, "depth": depth, "half_water": half_w,
                         "q": q, "join": float(join_s), "trace": chain})
    return branches


class BasinSurface:
    def __init__(self, terrain, source, profile, floor_strength, tributaries=(), *, gradual_shores=False,
                 point_bars=False, soft_trunk_banks=False, graded_lake_containment=False):
        self.terrain = terrain
        self.source = source
        self.profile = profile
        self.floor_strength = floor_strength
        self.gradual_shores = gradual_shores
        self.point_bars = point_bars
        self.tree = cKDTree(profile["path"])
        self.lake_distance = distance_transform_edt(~terrain.lake, sampling=terrain.dx)
        self.authored_depth = np.where(terrain.water, terrain.level - terrain.base, 0.)
        self.original = spline_filter(source, order=3)
        self.floor_offset = None
        self.trunk_ground = sample_field(terrain, source, profile["path"]) if soft_trunk_banks else None
        self.lake_aprons = self.containment_aprons() if graded_lake_containment else ()
        self.tributaries = []
        for branch in tributaries:
            path = branch["path"]
            apron = 150. if branch.get("gradedBanks") else 46.
            self.tributaries.append((branch, cKDTree(path), path.min(axis=0) - apron, path.max(axis=0) + apron))

    def containment_aprons(self):
        t = self.terrain
        support = 320.
        halo = int(np.ceil(support / t.dx)) + 2
        result = []
        protected = (t.floor > t.sea) & ~t.water
        for level in np.unique(t.floor[protected]):
            at = (t.floor == level) & protected
            y, x = np.nonzero(at)
            origin = np.maximum([y.min() - halo, x.min() - halo], 0)
            stop = np.minimum([y.max() + halo + 1, x.max() + halo + 1], len(at))
            view = tuple(slice(a, b) for a, b in zip(origin, stop))
            distance = distance_transform_edt(~at[view], sampling=t.dx).astype("f4")
            result.append((float(level), origin, stop, distance))
        return result

    def grade_containment(self, ground, points, position, dry, trunk_clearance, trunk_stage):
        """Round the dry protection edge while holding the authored stage."""
        original = ground.copy()
        dx = self.terrain.dx
        for level, origin, stop, distance in self.lake_aprons:
            cells = np.flatnonzero(dry & np.all(position >= origin[:, None], axis=0)
                                   & np.all(position <= (stop-1)[:, None], axis=0))
            if not cells.size:
                continue
            d = map_coordinates(distance, position[:, cells]-origin[:, None], order=1)
            allowance = level + .01 - .24 * np.maximum(d - dx, 0.)
            height = np.maximum(allowance - original[cells], 0.) * (1 - smootherstep((d - 120.) / 200.))
            active = height > 0.
            cells, height = cells[active], height[active]
            clearance = trunk_clearance[cells].copy()
            shoulder = trunk_stage[cells] + .62 * np.maximum(clearance, 0.)
            for branch, tree, lo, hi in self.tributaries:
                if not branch.get("drawsWater", True):
                    continue
                near = np.flatnonzero(np.all((points[cells] >= lo) & (points[cells] <= hi), axis=1))
                if near.size:
                    span, station = tree.query(points[cells[near]])
                    lateral = span - branch["half_water"][station]
                    clearance[near] = np.minimum(clearance[near], lateral)
                    bank = branch["stage"][station] + .62 * np.maximum(lateral, 0.)
                    shoulder[near] = np.minimum(shoulder[near], bank)
            influence = smootherstep((clearance - 8.) / 22.)
            room = np.maximum(shoulder - original[cells], 0.)
            raised = original[cells] + np.minimum(height, room) * influence
            ground[cells] = np.maximum(ground[cells], raised)

    def prepare_floodplain(self, smoothing):
        """Diffuse floodplain elevation across transects on the basin's own grid."""
        t = self.terrain
        size = len(self.source)
        axis = (np.arange(size) - (size - 1) / 2) * t.dx
        offset = np.zeros_like(self.source)
        support_extent = max(825., float(np.max(self.profile["width"] + 95. + 1.4 * self.profile["bank"])))
        for j in range(0, size, 32):
            yy, xx = np.meshgrid(axis[j:j + 32], axis, indexing="ij")
            points = np.column_stack((yy.ravel(), xx.ravel()))
            distance, _ = self.tree.query(points, distance_upper_bound=support_extent)
            close = np.isfinite(distance)
            section = np.zeros(len(points))
            ground = self.evaluate(points[close], with_bed=False, with_bars=False, with_banks=False,
                                   with_containment=False)[0]
            section[close] = ground - self.source[j:j + len(yy)].ravel()[close]
            offset[j:j + len(yy)] = section.reshape(yy.shape)
        offset = gaussian_filter(offset, smoothing / t.dx)
        self.floor_offset = spline_filter(offset, order=3)

    def evaluate(self, points, with_bed=True, *, with_bars=True, with_banks=True, with_containment=True):
        terrain = self.terrain
        profile = self.profile
        position = terrain_coordinates(terrain, points)
        original = map_coordinates(self.original, position, order=3, prefilter=False, mode="mirror")
        base = map_coordinates(terrain.base, position, order=1, mode="nearest")
        floor = map_coordinates(terrain.floor, position, order=0, mode="nearest")
        original_water, level = authored_water_at(terrain, position)
        distance, station = project(points, profile["path"], self.tree)
        samples = np.arange(len(profile["path"]))
        def at(key):
            value = profile[key]
            if value.ndim == 1:
                return np.interp(station, samples, value)
            return np.column_stack([np.interp(station, samples, side) for side in value.T])

        axis = at("path")
        normals = at("normal")
        signed = np.sum((points - axis) * normals, axis=1)
        side = (signed > 0).astype(np.intp)
        wide = at("width")[np.arange(len(side)), side]
        water = at("half_water")
        stage = at("stage")
        cut_depth = at("depth")
        banks = at("bank")[np.arange(len(side)), side]
        # A gentle overbank surface meets a rising and irregular colluvial
        # apron. Its slope tends to zero at the inner edge.
        floodplain = stage + 1.5 + .006 * np.maximum(distance - water, 0)
        r = (distance - wide) / (95 + 1.4 * banks)
        apron = np.clip(r, 0, 1)
        shelf = smootherstep((r - .10) / .55) * at("terrace")
        target = floodplain + banks * apron**(1.85 + .55 * shelf)
        support = 1 - smootherstep((r - .12) / .88)
        if self.floor_offset is None:
            if "floodplainActivity" in profile:
                support *= at("floodplainActivity")
            soil = np.clip(target - original, -37, 22) * support * self.floor_strength
        else:
            soil = map_coordinates(self.floor_offset, position, order=3, prefilter=False, mode="mirror")
            # Diffusing the excavation can bring material removal from an
            # adjacent bank under the river's graded floor. Keep the native
            # ground where it was already lower, and taper out across the plain.
            reached = 1 - smootherstep((distance - water - 22.) / 65.)
            lowest_cut = np.minimum(0., floodplain - original)
            soil += reached * np.maximum(0., lowest_cut - soil)
        if self.point_bars and with_bars:
            turning = at("curvature") * water
            inside_bend = np.sign(signed) * turning
            grade = at("grade")
            bar = smootherstep((inside_bend - .012) / .095) * (1 - smootherstep((grade - .001) / .006))
            radius = distance / water
            bar *= np.exp(-((radius - 1.75) / .84)**2) * smootherstep((radius - .97) / .5)
            soil += bar * (.28 + .029 * water)
        # Keep the existing spill approaches in place at authored lakes.
        shoreline = map_coordinates(self.lake_distance, position, order=1, mode="nearest")
        if self.gradual_shores:
            distance_to_shore = np.maximum(shoreline - 24., 0.)
            allowance = distance_to_shore * (.022 + .15 * smootherstep(distance_to_shore / 565.))
            soil *= allowance / np.maximum(np.hypot(allowance, soil), 1e-9)
        guard = (shoreline < 24.) | original_water | (stage < floor + .05)
        blend = smootherstep((shoreline - 24.) / 80.)
        ground = np.where(original_water, base, base + blend * (original + soil - base))
        if original_water.any():
            # Interpolate depth across the protected water footprint. A high
            # dry neighbour must leave the authored wet part below its level.
            depth = map_coordinates(self.authored_depth, position[:, original_water], order=1, mode="nearest")
            ground[original_water] = np.minimum(ground[original_water], level[original_water] - depth)
        if with_banks and self.trunk_ground is not None:
            # Shallow bank failure in the alluvial belt widens incised cuts
            # into gradual aprons. Steep headwaters retain their rock walls.
            incision = np.maximum(np.interp(station, samples, self.trunk_ground) - stage, 0.)
            bank_width = np.minimum(195., 2.4 * water + 5.1 * incision)
            radius = np.maximum(distance - water, 0.)
            bank_height = stage + .55 + .16*radius + .0018*radius**2
            gentle = smootherstep((.034 - at("grade")) / .024)
            exposure = gentle * smootherstep((incision - 1.) / 5.)
            weight = exposure * (1 - smootherstep(radius / bank_width))
            ground += np.where(guard, 0., weight * np.minimum(bank_height-ground, 0.))
        # The alluvial bed, bank toe and signed distance use the same
        # independent-of-sample-pitch construction.
        f = distance / water
        cross = stage + cut_depth * (f**2 - 1.)
        transition = 1 - smootherstep((f - .93) / .51)
        inside = (f < 1) & ~guard
        if with_bed:
            ground = np.where(guard, ground, ground + transition * (np.minimum(ground, cross) - ground))
            ground[inside] = np.minimum(ground[inside], stage[inside] - .025)
        if with_containment and self.lake_aprons:
            self.grade_containment(ground, points, position, ~original_water, distance - water, stage)
        ground[~original_water] = np.maximum(ground[~original_water], floor[~original_water] + .01)
        valid = (distance < 1.48 * water) & ~guard
        discharge = at("q")
        if with_bed:
            for branch, tree, lo, hi in self.tributaries:
                nearby = np.flatnonzero(np.all((points >= lo) & (points <= hi), axis=1) & ~valid & ~original_water)
                if not nearby.size:
                    continue
                d, s = project(points[nearby], branch["path"], tree)
                indices = np.arange(len(branch["path"]))
                w = np.interp(s, indices, branch["half_water"])
                draws_water = branch.get("drawsWater", True)
                if branch.get("gradedBanks"):
                    # Widen any incision into a graded bank where the
                    # native ground stands above the channel. This only
                    # excavates and tapers out before the surrounding slope.
                    stage_at = np.interp(s, indices, branch["stage"])
                    centre = np.column_stack([np.interp(s, indices, axis) for axis in branch["path"].T])
                    incision = np.maximum(sample_field(terrain, self.source, centre) - stage_at, 0.)
                    reach_m = np.minimum(120., 2.1*w + 4.8*incision)
                    cut = (d < reach_m) & (stage_at >= floor[nearby] + .03)
                    ids = nearby[cut]
                    radius = np.maximum(d[cut] - w[cut], 0)
                    bank = stage_at[cut] + .40 + .14*radius + .0018*radius**2
                    weight = 1-smootherstep((d[cut] - w[cut]) / np.maximum(reach_m[cut] - w[cut], .5))
                    ground[ids] += weight * np.minimum(bank - ground[ids], 0)
                in_reach = d < 1.65 * w
                ids = nearby[in_reach]
                station = s[in_reach]
                branch_level = np.interp(station, indices, branch["stage"])
                allowed = branch_level > floor[ids] + .05
                # Lower only the dry mouth at the lake's established spill.
                # The authored wet surface and bed are evaluated separately.
                source_level = branch.get("srcLevel")
                if source_level is not None:
                    # Its surveyed spill may cross a broad dry containment
                    # band. The cut stays confined to the specific outlet.
                    allowed |= abs(floor[ids] - source_level) < .03
                destination = branch.get("destLevel")
                if destination is not None:
                    from_mouth = (len(indices) - 1 - station) * 5.
                    inlet_shore = (abs(floor[ids] - destination) < .03) & (from_mouth < 140.)
                    allowed |= inlet_shore & (branch_level >= destination)
                ids = ids[allowed]
                s = station[allowed]
                fraction = (d[in_reach] / w[in_reach])[allowed]
                branch_level = branch_level[allowed]
                branch_depth = np.interp(s, indices, branch["depth"])
                section = branch_level + branch_depth * (fraction**2 - 1.)
                if not draws_water:
                    section = np.maximum(section, ground[ids] - .62)
                weight = 1 - smootherstep((fraction - .94) / .71)
                ground[ids] += weight * np.minimum(section - ground[ids], 0.)
                if draws_water:
                    stage[ids] = branch_level
                    distance[ids] = d[in_reach][allowed]
                    discharge[ids] = np.interp(s, indices, branch["q"])
                    valid[ids] = True
        wet = (valid & (ground < stage)) | original_water
        return ground, np.where(original_water, level, stage), wet, valid, distance, discharge


def capture_relief(terrain, source, archive, guide, amount):
    if archive is None or amount == 0:
        return source
    pitch = terrain.dx
    change = archive - source
    # Transfer the medium-scale structure from the long erosion run as a
    # controlled start and retain the broad hill mass from the same planet.
    middle = gaussian_filter(change, 39/pitch) - gaussian_filter(change, 435/pitch)
    area, captured, upland = captured_gullies(terrain, archive, guide)
    active = (area >= 90_000) & captured & upland
    distance = distance_transform_edt(~active, sampling=pitch)
    compound = .56 + .44 * np.exp(-(distance/210)**2)
    strength = amount * smootherstep((terrain.relief - 32) / 123) * compound * terrain.active
    out = source + strength * middle
    terrain.constrain(out)
    return out


def read_upland(path, terrain, source, core_sample):
    if path is None:
        return None, None
    reference, run = read_run(path)
    if reference.shape == source.shape and core_sample is None:
        return reference, run
    if core_sample is None:
        raise ValueError("The archived landscape must match the source or have a core sample.")
    h = json.loads(core_sample.with_suffix(".json").read_text())
    n = h["size"]
    if (n >= len(source) or reference.shape != (n, n) or (len(source) - n) % 2
            or any(h[k] != terrain.meta[k] for k in ("id", "lat", "lon", "radius", "spacing"))):
        raise ValueError("The archived core must use the same sample lattice and centre as the outer terrain.")
    side = (len(source) - n) // 2
    view = (slice(side, side + n),) * 2
    span = np.minimum(np.arange(n), np.arange(n)[::-1])
    influence = smootherstep(np.minimum(span[:, None], span) * terrain.dx / 730)
    blended = source.copy()
    blended[view] += influence * (reference - source[view])
    return blended, run


def limit_shore_offset(offset, water_distance):
    shore = np.maximum(water_distance - 32., 0.)
    budget = shore * (.035 + .36 * smootherstep(shore / 510.))
    bounded = offset * budget / np.maximum(np.hypot(budget, offset), 1e-9)
    taper = 1 - smootherstep((shore - 210.) / 490.)
    return offset + taper * (bounded - offset)


def regional_upland(path, terrain, source, strength, guide=None, spill_domain=None, *,
                    gradual_shores=False, smoothing_m=None, retain_lowland_grade=False):
    with np.load(path) as run:
        change = run["height"].astype(float) - run["initial"]
    parent = json.loads(path.with_suffix(".json").read_text())
    size = len(terrain.base)
    ratio = terrain.dx / parent["gridM"]
    axis = (np.arange(size) - (size - 1) / 2) * ratio + (len(change) - 1) / 2
    if axis[0] < 1:
        raise ValueError("The regional run must span the full fine domain.")
    yy, xx = np.meshgrid(axis, axis, indexing="ij")
    support = .92 if smoothing_m is None else smoothing_m / parent["gridM"]
    regional = gaussian_filter(change, support) if support else change
    offset = map_coordinates(regional, [yy, xx], order=3)
    water = distance_transform_edt(~terrain.water, sampling=terrain.dx)
    mask = smootherstep((terrain.relief - 24) / 123) * smootherstep((water - 25) / 165)
    if parent["kind"].startswith(("growth", "talus")) or parent["kind"] == "denudation":
        mask = smootherstep((water - 32) / 370)
        domain = Terrain(spill_domain) if spill_domain is not None else terrain
        for key in ("id", "lat", "lon", "radius", "spacing"):
            if domain.meta[key] != terrain.meta[key]:
                raise ValueError("The spill authority must share the review lattice.")
        if len(domain.base) < size or (len(domain.base) - size) % 2:
            raise ValueError("The spill authority must enclose the valley.")
        _, _, native_receiver, native_order = drainage(domain, domain.base)
        spill_corridors = outlet_protection(domain, native_receiver, native_order)
        clearance = distance_transform_edt(~spill_corridors, sampling=domain.dx)
        margin = (len(clearance) - size) // 2
        clearance = clearance[margin:margin + size, margin:margin + size]
        positive_budget = .23 * clearance
        offset = np.minimum(offset, positive_budget)
    if parent["kind"] == "piedmont":
        mask = smootherstep((water - 32) / 420)
        if guide is not None:
            active = np.zeros_like(source, dtype=bool)
            active.ravel()[guide] = True
            baseflow = distance_transform_edt(~active, sampling=terrain.dx)
            guard = np.minimum(baseflow, water)
            elevation_budget = np.maximum(guard - 105, 0) * .20
            # Keep foothill redistribution from changing the river's base
            # level or creating a steep cut where it meets the floodplain.
            offset *= elevation_budget / np.maximum(elevation_budget + abs(offset), 1e-9)
    if gradual_shores:
        # An imposed lake shoreline stays put while the surrounding terrain
        # rises or falls. Spread the change over its approach, with a smooth
        # allowance that only limits the terrain within the shore approach.
        offset = limit_shore_offset(offset, water)
    if retain_lowland_grade:
        # The regional mesh controls the hills. Fine runoff and sediment
        # control the low alluvial grade between them.
        dx = terrain.dx
        foot = gaussian_filter(minimum_filter(source, size=2*round(1250/dx)+1), 260/dx)
        relief = gaussian_filter(source - foot, 135/dx)
        mask *= smootherstep((relief - 32.) / 155.)
    refined = source + strength * mask * offset
    terrain.constrain(refined)
    return refined, parent


def refine_irregular_tributaries(terrain, ground, guide, years, step):
    """Erode fine headwaters on a mesh while the parent channels own base level."""
    fine = copy(terrain)
    dx = fine.dx
    ports = np.zeros_like(terrain.water)
    ports.flat[guide] = True
    shore = distance_transform_edt(~terrain.water, sampling=dx)
    trunk = distance_transform_edt(~ports, sampling=dx)
    fine.rim = terrain.rim | (shore < 75.) | (trunk < 92.)
    fine.active = ~(fine.rim | fine.water)
    fine.base = ground.copy()
    height = gaussian_filter(ground, 170 / dx)
    relief = np.maximum(ground - height, 0.)
    exposure = smootherstep(relief / 42.)
    fine.uplift = np.where(fine.active, .000068 * exposure, 0.)
    fine.creep_scale = 1.15 - .72*exposure
    strength = gaussian_filter(np.clip(1.42 - fine.erodibility, 0., 1.), 67/dx)
    fine.critical_slope = .35 + .49*strength
    process = IrregularFastscape(fine, 1.18e-6, .006, 7., rock_failure=.065,
                                 routing="steepest", channel_discharge=23_000.)
    for age in range(0, years, step):
        process.advance(min(years-age, step), fine.rain)
        if (age // step) % 250 == 0:
            print(f"Fine irregular tributaries: {age / 1e6:.3f} Myr", flush=True)
    return process.raster_surface()


def field_grid(surface, x, y, with_bed=True):
    fields = [[], [], [], [], [], []]
    for j in range(0, len(y), 24):
        yy, xx = np.meshgrid(y[j:j + 24], x, indexing="ij")
        points = np.column_stack((yy.ravel(), xx.ravel()))
        for field, samples in zip(fields, surface.evaluate(points, with_bed)):
            field.append(samples)
    return [np.concatenate(field).reshape((len(y), len(x))) for field in fields]


def retain_native_detail(terrain, ground, amount):
    """Carry the short part of the game's existing erosion detail into exposed hillsides."""
    t, dx = terrain, terrain.dx
    native = t.samples[..., 1].astype(float) - t.samples[..., 0]
    residual = native - gaussian_filter(native, 40 / dx)
    slope = np.hypot(*np.gradient(gaussian_filter(ground, 53 / dx), dx))
    shore = distance_transform_edt(~t.water, sampling=dx)
    support = smootherstep((slope - .18) / .36) * smootherstep((shore - 120) / 300)
    height = ground + amount * support * residual * t.active
    t.constrain(height)
    return height, float(np.sqrt(np.mean((height - ground)**2)))


def write_field_ground(path, surface, half, pitch):
    """Stream the canonical bed-free domain into the production bake sampler."""
    t = surface.terrain
    side = half // pitch
    axis = np.arange(-side, side + 1) * pitch
    with path.open("wb") as output:
        for j in range(0, len(axis), 32):
            yy, xx = np.meshgrid(axis[j:j + 32], axis, indexing="ij")
            points = np.column_stack((yy.ravel(), xx.ravel()))
            ground = surface.evaluate(points, with_bed=False)[0].reshape(xx.shape)
            wet, level = authored_water_at(t, terrain_coordinates(t, points))
            stage = np.where(wet, level, -1e9).reshape(ground.shape)
            np.stack([ground, stage], axis=-1).astype("<f4").tofile(output)
    return {"size": len(axis), "spacing": pitch}


def apply_shore_surveys(path, spec, terrain, surveys):
    """Use direct game samples around lake mouths while preserving native nodes."""
    size, pitch = spec["size"], spec["spacing"]
    half = (size-1) // 2 * pitch
    ground = np.memmap(path, dtype="<f4", shape=(size, size, 2), mode="r+")
    reports = []
    for sample in surveys:
        meta = json.loads(sample.with_suffix(".json").read_text())
        if any(meta[key] != terrain.meta[key] for key in ("id", "lat", "lon", "radius", "seaLevel")):
            raise ValueError("The shore survey must use the same world projection and authored terrain.")
        count, step = meta["size"], meta["spacing"]
        origin = np.asarray(meta.get("originSouthEastM", [0, 0]))
        if (step <= 0 or count % 2 != 1 or pitch % step or origin.shape != (2,) or
                not np.isfinite(origin).all() or np.any(origin % step)):
            raise ValueError("The shore survey must align with the fine ground lattice.")
        span = (count - 1) * step / 2
        if span < 64 or np.any(abs(origin) + span > half):
            raise ValueError("Use a shore survey with at least 128 m of support inside the field.")
        data = np.memmap(sample, shape=(count, count, 13), dtype="<f4", mode="r")
        axes = [np.arange(np.ceil((o-span)/pitch), np.floor((o+span)/pitch)+1)*pitch for o in origin]
        local = [((axis - o + span) / step).astype(np.intp) for axis, o in zip(axes, origin)]
        indices = [((axis + half) / pitch).astype(np.intp) for axis in axes]
        values = data[np.ix_(*local)]
        shared = [np.flatnonzero(axis % terrain.dx == 0) for axis in axes]
        native = [axis[index] for axis, index in zip(axes, shared)]
        native_local = [((axis - o + span)/step).astype(np.intp) for axis, o in zip(native, origin)]
        main = [(axis/terrain.dx + (len(terrain.base)-1)/2).astype(np.intp) for axis in native]
        expected = terrain.samples[np.ix_(*main)][..., :4]
        if not expected.size or not np.array_equal(data[np.ix_(*native_local)][..., :4], expected):
            raise ValueError("The high-resolution shore and native terrain disagree on shared points.")
        height, level, relative, lake = np.moveaxis(values[..., 1:5], -1, 0)
        wet = (lake >= 0) & (relative < 1.) & (height < level)
        previous = ground[np.ix_(*indices)]
        y, x = np.meshgrid(*(axis-o for axis, o in zip(axes, origin)), indexing="ij")
        edge = span - np.maximum(abs(y), abs(x))
        weight = np.clip((edge - 20.) / 44., 0., 1.)
        sea = terrain.meta["seaLevel"]
        coastal = (previous[..., 1] == sea) | (height <= sea)
        support = (wet | (previous[..., 1] > -1e8)) & (weight > 0.) & ~coastal
        updated = previous.copy()
        updated[..., 0] += np.where(support, weight * (height - previous[..., 0]), 0.)
        updated[..., 1] = np.where(support & (weight > .5), np.where(wet, level, -1e9), previous[..., 1])
        fixed = np.ix_(*shared)
        protected = terrain.water[np.ix_(*main)]
        if not np.array_equal(updated[fixed][protected], previous[fixed][protected]):
            raise ValueError("The shore survey moved a protected lake sample.")
        ground[np.ix_(*indices)] = updated
        with sample.open("rb") as data:
            digest = hashlib.file_digest(data, "sha256").hexdigest()
        reports.append({"file": sample.name, "sha256": digest, "originSouthEastM": origin.tolist(),
                        "samplePitchM": step, "matchingNativeSamples": int(expected.size//4),
                        "lakeMaskChanges": int(np.count_nonzero(updated[..., 1] != previous[..., 1]))})
    ground.flush()
    return reports


def close_views(output, surface, ground, spacing, width):
    """Render near rivers on a finer sampling lattice than the watershed view."""
    path = surface.profile["path"]
    half = width / 2
    keep = np.max(abs(path), axis=1) < half - 64.
    split = np.flatnonzero(np.diff(np.r_[False, keep, False])).reshape(-1, 2)
    if not len(split):
        return {}
    first, last = split[np.argmax(split[:, 1] - split[:, 0])]
    poses = ground_cameras(ground, path[first:last] + half, spacing, count=3)
    extent, pitch = 4608, 4
    axis = np.arange(-extent/2, extent/2 + 1, pitch)
    series = {}
    for i, (yaw, distance, x, y, clearance) in enumerate(poses, 1):
        key = f"comparison-{i}"
        x0, y0 = round(x/pitch)*pitch, round(y/pitch)*pitch
        x_axis, y_axis = axis + x0, axis + y0
        h, level, wet, *_ = field_grid(surface, x_axis, y_axis)
        terrain = surface.terrain
        centre = len(terrain.base)//2
        yy, xx = np.meshgrid(y_axis/terrain.dx + centre, x_axis/terrain.dx + centre, indexing="ij")
        climate = [map_coordinates(terrain.samples[..., band], [yy, xx], order=1) for band in (6, 5, 7)]
        render = render_asset(output, key, h, level, wet, *climate, pitch, width=extent)
        render["originSouthEastM"] = [y0, x0]
        series[key] = {"render": render, "groundPose": [yaw, distance, x-x0, y-y0, clearance],
                       "detailFocus": [x-x0, y-y0], "views": ["detail", "ground"]}
    return series


def check_windows(surface):
    # Two independently evaluated tiles use different origins and identical
    # spacing. The returned rows overlap in exact world coordinates.
    metres = np.arange(-672., 673., 2.)
    path = surface.profile["path"]
    centre = 2 * np.rint(path[np.argmin(np.linalg.norm(path, axis=1))] / 2)
    y, x = metres + centre[:, None]
    left = field_grid(surface, x, y)
    right = field_grid(surface, x + 192., y + 192.)
    half = 96
    rows = left[0].shape[0] - half
    cuts = [float(np.max(abs(x[half:, half:] - y[:rows, :rows]))) for x, y in zip(left[:2], right[:2])]
    occupancy, components = label(left[2][half:, half:] & left[3][half:, half:], np.ones((3, 3)))
    population = np.bincount(occupancy.ravel())[1:]
    return {"sharedSamples": rows**2, "maxHeightDifferenceM": cuts[0], "maxStageDifferenceM": cuts[1],
            "sharedWetSamples": int(left[2][half:, half:].sum()),
            "wetDifferences": int(np.count_nonzero(left[2][half:, half:] ^ right[2][:rows, :rows])),
            "riverComponentsInOverlap": int(components),
            "largestRiverComponentShare": float(population.max(initial=0) / max(int(population.sum()), 1))}


def author_check(surface, n):
    t = surface.terrain
    positions = np.column_stack(np.nonzero(t.water))
    points = (positions - (len(t.base) - 1) / 2) * t.dx
    height, stage, wet, *_ = surface.evaluate(points)
    index = tuple(positions.T)
    view = np.s_[len(t.base)//2-n:len(t.base)//2+n+1, len(t.base)//2-n:len(t.base)//2+n+1]
    return {"wetSamples": len(points), "dryOriginalWaterSamples": int((~wet).sum()),
            "maxWetGroundChangeM": float(np.max(abs(t.base[index] - height), initial=0)),
            "maxWetStageChangeM": float(np.max(abs(t.level[index] - stage), initial=0)),
            "coastAndLakesInNativeCrop": int(t.water[view].sum())}


def parent_exit_match(handoff, point):
    point = np.asarray(point)
    exits = handoff.get("exits", [])
    face = int(np.argmax(abs(point)))
    side = np.sign(point[face])
    choices = [edge for edge in exits if abs(edge["b"][1-face] - side*handoff["half"]) <= .1]
    if not choices:
        return None
    choice = min(choices, key=lambda edge: np.linalg.norm(np.asarray(edge["b"][::-1]) - point))
    separation = np.linalg.norm(np.asarray(choice["b"][::-1]) - point)
    return {"parentBasin": choice["basin"], "parentCell": choice["cell"],
            "parentReceiver": choice["to"],
            "parentDischargeM3s": choice["discharge"], "offsetM": float(separation)}


def fit_bank_stage(surface, natural_banks=False):
    """Set stage from overbank containment before either version cuts the bed."""
    p = surface.profile
    ds = float(np.median(np.diff(p["s"])))
    caps = []
    for side in (-1, 1):
        for clearance in (1., 4., 8.):
            offset = p["half_water"] + clearance
            points = p["path"] + p["normal"] * (side * offset)[:, None]
            natural = sample_field(surface.terrain, surface.source, points)
            height = natural if natural_banks else surface.evaluate(points, with_bed=False)[0]
            caps.append(height - .35)
    bank = np.min(np.stack(caps), axis=0)
    bank = maximum_filter1d(bank, size=3)
    original = p["stage"]
    constrained = np.minimum.accumulate(np.minimum(original, bank))
    smoothed = gaussian_filter1d(constrained, 37 / ds, mode="nearest")
    stage = np.minimum(constrained, smoothed)
    terminal = p.get("receiverStage")
    if terminal is not None:
        stage = np.maximum(stage, terminal)
        stage[-1] = terminal
    p["stage"] = stage
    p["grade"] = -np.gradient(stage, p["s"])
    return float(np.max(original - stage))


def fit_branch_stages(surface, tributaries, natural_banks=False):
    report = []
    terrain = surface.terrain
    outlets = {}
    for branch in tributaries:
        if branch.get("authoritativeStage"):
            report.append({"loweringM": 0., "protectedFloorConflicts": 0,
                           "receivingBankConflictM": 0., "sharedDownstreamStage": True})
            continue
        path, level = branch["path"], branch["stage"]
        normal = normalized_directions(path)
        arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
        receiver = outlets.get(branch.get("receiverOutletId"))
        if receiver is not None:
            out = int(np.argmin(np.linalg.norm(receiver["path"] - path[-1], axis=1)))
            stage = receiver["stage"][out]
            blend = 1 - smootherstep((arc[-1] - arc) / 230.)
            level = np.minimum.accumulate(level + (stage - level[-1]) * blend)
            branch["receiverStage"] = float(stage)
        half_water = branch["half_water"]
        bank = np.full(len(path), np.inf)
        lake_levels = [branch[key] for key in ("srcLevel", "destLevel") if branch.get(key) is not None]
        for side in (-1., 1.):
            for clearance in (1., 2., 4., 6., 8.):
                points = path + normal * (side * (half_water + clearance))[:, None]
                height = surface.evaluate(points, with_bed=False, with_containment=False)[0]
                if natural_banks:
                    height = np.minimum(height, sample_field(terrain, surface.source, points))
                lake_level = sample_field(terrain, terrain.level, points, order=0)
                lake_water = sample_field(terrain, terrain.lake, points, order=0)
                same_body = lake_water & np.isin(lake_level, lake_levels)
                bank = np.minimum(bank, np.where(same_body, np.inf, height - .29))
        gain = np.ones_like(arc)
        if branch.get("srcLevel") is not None:
            gain *= smootherstep(arc/76.)
        anchored = any(branch.get(key) is not None for key in ("destLevel", "join", "receiverStage"))
        if anchored:
            gain *= smootherstep((arc[-1] - arc)/76.)
        # The source and receiver own the connection stage. If a nearby
        # bank cannot contain that stage, report that route for relocation.
        bank = maximum_filter1d(bank, size=3)
        fit = np.minimum.accumulate(level - gain * np.maximum(level - bank, 0.))
        mismatch = float(max(level[-1] - fit[-1], 0.)) if anchored else 0.
        if anchored:
            fit = np.maximum(fit, level[-1])
        floor = sample_field(terrain, terrain.floor, path, order=0)
        valid = floor + .05 <= fit
        anchored_water = sample_field(terrain, terrain.water, path, order=0)
        if branch.get("srcLevel") is not None:
            source = branch["srcLevel"]
            valid |= abs(floor-source) < .03
        if branch.get("destLevel") is not None:
            dest = branch["destLevel"]
            valid |= (abs(floor-dest) < .03) & ((arc[-1]-arc) < 140.) & (fit >= dest)
        fit[~valid & ~anchored_water] = level[~valid & ~anchored_water]
        branch["stage"] = np.minimum.accumulate(fit)
        if branch.get("outletId") is not None:
            outlets[branch["outletId"]] = branch
        report.append({"loweringM": float(np.max(level - branch["stage"])),
                       "protectedFloorConflicts": int((~valid & ~anchored_water).sum()),
                       "receivingBankConflictM": mismatch})
    return report


def give_tributary_bank_room(surface, branch, dry_floor_distance, dry_floor_level):
    """Keep a relocated tributary clear of high protected lake ground."""
    terrain = surface.terrain
    path, stage, width = (branch[key] for key in ("path", "stage", "half_water"))
    span = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    movable = smootherstep(np.minimum(span, span[-1] - span) / 110.)
    normal = normalized_directions(path)
    offsets = np.arange(-48., 49., 8.)
    trials = path[:, None, :] + (movable[:, None] * offsets)[:, :, None] * normal[:, None, :]
    probes = trials.reshape(-1, 2)
    distance = sample_field(terrain, dry_floor_distance, probes).reshape(trials.shape[:2])
    level = sample_field(terrain, dry_floor_level, probes, order=0).reshape(distance.shape)
    clearance = np.maximum(distance - width[:, None] - .5 * terrain.dx, 0.)
    conflict = np.maximum(level - stage[:, None] - .56 * clearance, 0.)
    centre = len(offsets) // 2
    if not np.any(conflict[:, centre] > .3):
        return branch, 0.
    bed = surface.evaluate(probes, with_bed=False, with_containment=False)[0].reshape(distance.shape)
    costs = 2.5 * conflict + .045 * abs(offsets) + 3.7 * np.maximum(bed - bed[:, centre, None] - .4, 0.)
    water = sample_field(terrain, terrain.water, probes, order=0).reshape(distance.shape)
    costs[water] = np.inf
    choice = offsets[np.argmin(costs, axis=1)] * movable
    shift = movable * gaussian_filter1d(choice, 36. / np.median(np.diff(span)), mode="nearest")
    adjusted = path + normal * shift[:, None]
    if sample_field(terrain, terrain.water, adjusted, order=0).any():
        return branch, 0.
    floor = sample_field(terrain, terrain.floor, adjusted, order=0)
    if ((floor + .05 > stage) & (abs(shift) > .01)).any():
        return branch, 0.
    return {**branch, "path": adjusted}, float(np.max(abs(shift)))


def load_surveyed_parent(path, terrain, surface, inlet, cut_limit):
    """Check a surveyed grade against the current regional surface."""
    survey = json.loads(path.read_text())
    for key in ("id", "lat", "lon", "radius", "spacing"):
        if survey["site"][key] != terrain.meta[key]:
            raise ValueError("The river survey must share the native sampling lattice.")
    if survey["inletCell"] != inlet:
        raise ValueError("The surveyed course must join the selected planet inlet.")
    points = np.asarray(survey["pathSouthEastM"], dtype=float)
    if points.ndim != 2 or points.shape[1] != 2 or not np.isfinite(points).all():
        raise ValueError("A surveyed path must contain finite south and east coordinates.")
    rc = np.rint(points / terrain.dx + (len(surface)-1) / 2).astype(np.intp)
    if (len(rc) < 3 or not np.allclose(points, (rc - (len(surface)-1) / 2) * terrain.dx)
            or np.any(np.max(abs(np.diff(rc, axis=0)), axis=1) != 1)):
        raise ValueError("The surveyed path must cross consecutive native cells.")
    route = np.ravel_multi_index(rc.T, surface.shape)
    if np.unique(route).size != len(route) or not terrain.rim.flat[route[-1]] or terrain.water.flat[route].any():
        raise ValueError("The dry surveyed course must reach the domain edge without crossing water or itself.")
    bed = gaussian_filter(np.where(terrain.lake, terrain.level, surface), 32. / terrain.dx).ravel()[route]
    arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))]
    stage = float(survey["outletStageM"])
    profile = np.minimum.accumulate(bed - .25 + .00008 * arc) - .00008 * arc
    if (not np.isfinite(stage) or stage > profile[-1] + .05 or np.max(bed - profile) > cut_limit
            or bed[-1] - stage > cut_limit):
        raise ValueError("The surveyed grade is inconsistent with the transferred regional terrain.")
    return route, stage


def grade_at_confluence(branch, receiver, stage, weight):
    distance, closest = cKDTree(receiver["path"]).query(branch["path"])
    bank = branch["half_water"] + receiver["half_water"][closest]
    overlap = weight * (1. - smootherstep((distance - bank) / 24.))
    level = np.maximum(stage, receiver["stage"][closest])
    branch["stage"] -= overlap * np.maximum(branch["stage"] - level, 0.)
    branch["stage"] = np.maximum(np.minimum.accumulate(branch["stage"]), stage)
    branch["stage"][-1] = stage


def couple_trunk_to_receiver(local, receiving, station):
    position = np.array([np.interp(station, receiving["s"], axis) for axis in receiving["path"].T])
    stage = float(np.interp(station, receiving["s"], receiving["stage"]))
    arc = local["s"]
    weight = smootherstep((arc - arc[-1] + 210.) / 210.)
    local["path"] += weight[:, None] * (position - local["path"][-1])
    local["normal"] = normalized_directions(local["path"])
    ds = float(np.median(np.diff(arc)))
    curvature = -np.einsum("ij,ij->i", np.gradient(local["path"], ds, axis=0),
                           np.gradient(local["normal"], ds, axis=0))
    local["curvature"] = gaussian_filter1d(curvature, 13/ds)
    local["stage"] += weight * (stage - local["stage"][-1])
    if "half_water" in local and "half_water" in receiving:
        grade_at_confluence(local, receiving, stage, weight)
    else:
        local["stage"] = np.maximum(np.minimum.accumulate(local["stage"]), stage)
        local["stage"][-1] = stage
    local["grade"] = -np.gradient(local["stage"], arc)
    local["receiverStage"] = np.float64(stage)
    return position.tolist(), stage


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path)
    parser.add_argument("handoff", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--archive-core-sample", type=Path,
                        help="Centre a smaller archived solve using its original, aligned sample metadata.")
    parser.add_argument("--kind", choices=["fair", "migration", "swept", "retreat", "kinoshita", "belted", "alluvial", "observed", "howard"],
                        default="migration")
    parser.add_argument("--measured-bends", type=Path)
    parser.add_argument("--regional-bake", type=Path, help="Use the long 64 m massif evolution as upland forcing.")
    parser.add_argument("--regional-smoothing-m", type=float,
                        help="Physical smoothing radius in metres when transferring parent relief.")
    parser.add_argument("--spill-domain", type=Path,
                        help="Use a common, enclosing terrain domain to protect surveyed spill grades.")
    parser.add_argument("--gradual-shores", action="store_true",
                        help="Spread regional changes over authored lake approaches.")
    parser.add_argument("--refine-years", type=int, default=0, help="Incise the evolved parent at the terrain pitch.")
    parser.add_argument("--refine-step", type=int, default=2000)
    parser.add_argument("--refine-rock-faces", action="store_true", help="Let the larger headwaters expose steeper rock walls.")
    parser.add_argument("--refine-irregular", action="store_true", help="Erode fine hills on a triangular mesh.")
    parser.add_argument("--retain-native-detail", type=float, default=0.,
                        help="Retain this fraction of the game's shortest existing erosion detail on hillsides.")
    parser.add_argument("--floor-strength", type=float, default=1.)
    parser.add_argument("--bankfull-ratio", type=float, default=1.,
                        help="Bank-forming peak flow divided by annual mean runoff.")
    parser.add_argument("--lateral-migration", type=float, default=1., help="Scale bend movement through the alluvial belt.")
    parser.add_argument("--bend-span", type=float, default=10.2, help="Set the length scale of individual alluvial bends in channel widths.")
    parser.add_argument("--upstream-skew", type=float, default=0., help="Move the bend apex upstream when positive.")
    parser.add_argument("--bend-maturity", type=float, default=0.,
                        help="How much of the open alluvial belt is occupied by initially small bends.")
    parser.add_argument("--continuous-bends", action="store_true",
                        help="Join successive alluvial bends through continuous inflection tangents.")
    parser.add_argument("--bend-reach-variation", type=float, default=0.,
                        help="Vary bend growth and spacing across groups of consecutive alluvial bends.")
    parser.add_argument("--point-bars", action="store_true", help="Deposit low shelves on the inside of open bends.")
    parser.add_argument("--floor-smoothing", type=float, default=46., help="Floodplain diffusion radius in metres.")
    parser.add_argument("--survey-valley", action="store_true",
                        help="Expand the alluvial floor to the surveyed cross-valley walls in open reaches.")
    parser.add_argument("--soft-trunk-banks", action="store_true",
                        help="Let incised banks relax across shallow alluvial reaches.")
    parser.add_argument("--seat-in-valley", action="store_true",
                        help="Align the smoothed trunk to a continuous low path within the routed valley.")
    parser.add_argument("--keep-bends-on-floor", action="store_true",
                        help="Restrict the local lateral migration to terrain that lies in the valley floor.")
    parser.add_argument("--confluence-cut-limit", type=float,
                        help="Maximum excavation in metres on a relocated tributary approach.")
    parser.add_argument("--retain-lowland-grade", action="store_true",
                        help="Keep the surveyed lowland grade during transfer of regional hillslope erosion.")
    parser.add_argument("--graded-lake-containment", action="store_true",
                        help="Blend the dry containment boundary into the floodplain at a gradual slope.")
    parser.add_argument("--relax-tributary-banks", action="store_true",
                        help="Give a relocated tributary room beside high protected lake ground.")
    parser.add_argument("--meet-at-banks", action="store_true",
                        help="Allow lowland tributaries to join once the wet bank widths meet.")
    parser.add_argument("--secondary-planet-inlet", type=int,
                        help="Route a second incoming planet reach to its shared downstream valley.")
    parser.add_argument("--surveyed-parent-route", type=Path,
                        help="Use a surveyed native route with a water stage at the downstream port.")
    parser.add_argument("--upland", type=float, default=1.)
    parser.add_argument("--spacing", type=int, choices=[8, 16], default=16)
    parser.add_argument("--view-width", type=int, choices=[8192, 16384], default=8192)
    parser.add_argument("--river-field-input", action="store_true",
                        help="Export the floodplain before the fine bed and banks for a production river field trial.")
    parser.add_argument("--close-views", action="store_true",
                        help="Export three river-front camera crops at 4 m.")
    parser.add_argument("--natural-pitch", type=int, choices=[4, 8, 16], default=8,
                        help="World-space ground sample pitch for the paged river bake, independent of render mesh.")
    parser.add_argument("--shore-survey", action="append", type=Path, default=[],
                        help="Use a high-resolution authored lake survey in the ground export.")
    parser.add_argument("--fit-bank-stage", action="store_true",
                        help="Grade the river to the floodplain's low banks before cutting either bed.")
    parser.add_argument("--natural-banks", action="store_true",
                        help="Use the native banks as stage ceilings before applying the alluvial floor.")
    parser.add_argument("--lake-outlets", choices=["native", "nearby", "regional", "native-first"])
    parser.add_argument("--route-outlets-to-parent", action="store_true",
                        help="Include the imported river as a downhill receiver for surveyed lake outlets.")
    parser.add_argument("--merge-spill-feeders", action="store_true",
                        help="Share lake outlet beds with feeders following the same drainage trace.")
    parser.add_argument("--plunge-pools", action="store_true",
                        help="Deepen outlet beds locally at steep rocky drops.")
    parser.add_argument("--soften-alluvial-spillways", action="store_true",
                        help="Let outlet reaches bend through the deposited floodplain.")
    parser.add_argument("--capture-crossings", action="store_true",
                        help="Join lowland channels at their first compatible crossing.")
    parser.add_argument("--aggrade-backwaters", action="store_true",
                        help="Build alluvial floors in enclosed backwaters below a downstream control.")
    parser.add_argument("--sediment-runout", type=float, default=0.,
                        help="Overbank extent of the deposit in metres, or zero for unrestricted fill.")
    parser.add_argument("--stage-linked-deposition", action="store_true",
                        help="Distribute sediment to low banks backed up by the receiving river stage.")
    parser.add_argument("--wet-season", action="store_true",
                        help="Render seasonal lake overflow alongside the annual water balance.")
    parser.add_argument("--local-trunk", action="store_true",
                        help="Use the largest sustained channel arising inside the parent watershed.")
    parser.add_argument("--prefer-headwaters", action="store_true",
                        help="Prefer a trunk supplied by the massif's headwaters.")
    parser.add_argument("--trunk-origin-m", nargs=2, type=float, metavar=("SOUTH", "EAST"),
                        help="Trace the same world-space headwater in an independent basin domain.")
    parser.add_argument("--full-headwaters", action="store_true",
                        help="Follow the local trunk back to its perennial source.")
    parser.add_argument("--respect-valley-grade", action="store_true",
                        help="Resolve conflicts between an imported lake approach and a lower natural valley.")
    parser.add_argument("--planet-reach-cell", type=int,
                        help="Keep the same coarse river when expanding the basin domain.")
    parser.add_argument("--parent-cut-limit", type=float,
                        help="Search for an imported river corridor within this excavation depth in metres.")
    parser.add_argument("--parent-port-slack", type=float, default=0.,
                        help="Search this far along the boundary for the surveyed inlet and outlet.")
    parser.add_argument("--include-parent", action="store_true",
                        help="Solve the separate parent throughflow alongside an on-site trunk.")
    parser.add_argument("--connect-gullies", action="store_true",
                        help="Carry incised mountain-front drainage into streams and fans.")
    parser.add_argument("--feeder-flow", type=float, default=0.,
                        help="Minimum tributary discharge in m³/s. Zero disables feeder refinement.")
    args = parser.parse_args()
    if not 0 <= args.floor_strength <= 1 or not 0 <= args.upland <= 2 or min(args.floor_smoothing, args.feeder_flow) < 0:
        parser.error("Use floor strength in 0–1, upland relief in 0–2 and nonnegative smoothing and feeder flow.")
    if args.kind == "observed" and args.measured_bends is None:
        parser.error("The observed bend run needs a reference centreline.")
    if args.regional_bake is not None and args.archive is not None:
        parser.error("Choose one upland source.")
    if args.regional_smoothing_m is not None and (args.regional_smoothing_m < 0 or not np.isfinite(args.regional_smoothing_m)):
        parser.error("Regional smoothing must be nonnegative and finite.")
    if args.retain_lowland_grade and args.regional_bake is None:
        parser.error("Lowland grade retention requires a regional erosion bake.")
    if args.refine_years < 0 or args.refine_step <= 0:
        parser.error("Use positive fine steps and a nonnegative refinement duration.")
    if not 0 <= args.retain_native_detail <= 1:
        parser.error("Existing fine detail must be retained by a fraction between zero and one.")
    if args.bankfull_ratio < 1. or not np.isfinite(args.bankfull_ratio):
        parser.error("Bank-forming flow must be finite and at least the mean runoff.")
    if not 0 <= args.lateral_migration <= 2.:
        parser.error("Use a lateral migration multiplier between zero and two.")
    if not 4 <= args.bend_span <= 30:
        parser.error("Use an alluvial bend span between four and 30 channel widths.")
    if not -.25 <= args.upstream_skew <= .25:
        parser.error("Use upstream skew between -0.25 and 0.25.")
    if not 0. <= args.bend_maturity <= 1. or (args.bend_maturity and args.kind != "alluvial"):
        parser.error("Use a bend maturity between zero and one with alluvial bends.")
    if args.continuous_bends and (args.kind != "alluvial" or args.bend_maturity):
        parser.error("The continuous bend trial uses the alluvial mode and its own bend geometry.")
    if not 0. <= args.bend_reach_variation <= 1. or (args.bend_reach_variation and not args.continuous_bends):
        parser.error("Use reach variation between zero and one with continuous bends.")
    if args.sediment_runout < 0 or not np.isfinite(args.sediment_runout):
        parser.error("Overbank extent must be finite and nonnegative.")
    if args.stage_linked_deposition and not args.aggrade_backwaters:
        parser.error("Stage-linked deposition needs backwater aggradation.")
    if args.confluence_cut_limit is not None and (
            not np.isfinite(args.confluence_cut_limit) or args.confluence_cut_limit <= .25):
        parser.error("Set a tributary excavation limit greater than 0.25 m.")
    if args.relax_tributary_banks and args.confluence_cut_limit is None:
        parser.error("Relocating tributary banks needs a confluence excavation budget.")
    if args.meet_at_banks and not args.capture_crossings:
        parser.error("Bank contacts require the crossing and junction solve.")
    if args.secondary_planet_inlet is not None and (not args.include_parent or args.parent_cut_limit is None):
        parser.error("A second planet inlet requires the excavation-limited parent corridor.")
    if args.surveyed_parent_route is not None and (not args.include_parent or args.parent_cut_limit is None):
        parser.error("A surveyed parent course requires the imported river and an excavation budget.")
    if (args.include_parent or args.trunk_origin_m is not None or args.full_headwaters) and not args.local_trunk:
        parser.error("The separate throughflow and shared headwater need a local trunk.")
    if args.trunk_origin_m is not None and not np.isfinite(args.trunk_origin_m).all():
        parser.error("Use finite coordinates for the shared headwater.")
    if args.respect_valley_grade and not args.include_parent:
        parser.error("Valley grade reconciliation requires an imported throughflow.")
    if args.route_outlets_to_parent and not (args.include_parent and args.lake_outlets):
        parser.error("Routing outlets to the parent requires the imported river and lake outlet solve.")
    if args.shore_survey and not args.river_field_input:
        parser.error("A shore survey needs the fine river-field ground export.")
    if args.parent_cut_limit is not None and (
            not np.isfinite(args.parent_cut_limit) or args.parent_cut_limit <= .25 or not args.include_parent):
        parser.error("A positive excavation budget greater than .25 m needs an imported throughflow.")
    if args.parent_port_slack < 0 or not np.isfinite(args.parent_port_slack) or (
            args.parent_port_slack and args.parent_cut_limit is None):
        parser.error("Surveyed port slack needs an excavation limit and a finite, nonnegative distance.")
    start = time.monotonic()
    args.output.mkdir(parents=True, exist_ok=True)
    terrain = Terrain(args.sample, forcing=Forcing(regional_transport=True))
    source = terrain.base.astype(float)
    handoff = json.loads(args.handoff.read_text())
    if (any(handoff["site"][k] != terrain.meta[k] for k in ("id", "lat", "lon")) or
            handoff["radius"] != terrain.meta["radius"] or handoff["spacing"] != terrain.dx or
            handoff["half"] * 2 != (len(source)-1)*terrain.dx):
        parser.error("Handoff must match the authoritative basin domain.")
    reach = main_reach(handoff, args.planet_reach_cell)
    if not reach:
        parser.error("The planet graph contains no on-site river to refine.")
    if args.local_trunk:
        # This branch originates inside the valley and does not consume the
        # parent throughflow. Keep the parent route as a separate constraint.
        points = np.rint(planar(terrain, centre_line(reach))).astype(int)
        guide = np.ravel_multi_index(points.T, source.shape, mode="clip")
    else:
        guide = find_corridor(terrain, source, reach, shore_clearance=112.)
    reference, archive_run = read_upland(args.archive, terrain, source, args.archive_core_sample)
    natural = capture_relief(terrain, source, reference, guide, args.upland)
    if args.regional_bake:
        natural, archive_run = regional_upland(args.regional_bake, terrain, source, args.upland, guide, args.spill_domain,
                                               gradual_shores=args.gradual_shores, smoothing_m=args.regional_smoothing_m,
                                               retain_lowland_grade=args.retain_lowland_grade)
    local_settings = None
    process_half = min(handoff["half"], 8192.)
    imported_guide = None
    surveyed_stage = None
    secondary_guide = None
    secondary_receiver = None
    secondary_reach = None
    shared_station = None
    captured_at = None
    if args.local_trunk:
        if args.include_parent:
            if args.surveyed_parent_route is not None:
                imported_guide, surveyed_stage = load_surveyed_parent(
                    args.surveyed_parent_route, terrain, natural, reach[0]["cell"], args.parent_cut_limit)
            else:
                imported_guide = find_corridor(terrain, natural, reach, shore_clearance=24.,
                                               width=3600. if args.parent_cut_limit is not None else 2900.,
                                               cut_limit=args.parent_cut_limit, port_slack=args.parent_port_slack)
            guide = imported_guide
        guide, local_settings = local_trunk(terrain, natural, local_runoff(terrain), guide, process_half,
                                           prefer_headwaters=args.prefer_headwaters, headwater=args.trunk_origin_m,
                                           full_headwaters=args.full_headwaters)
    if args.refine_years:
        if args.refine_irregular:
            natural = refine_irregular_tributaries(terrain, natural, guide, args.refine_years, args.refine_step)
        else:
            natural = refine_massif(terrain, natural, guide, args.refine_years, args.refine_step,
                                    rock_faces=args.refine_rock_faces)
    retained_rms = None
    if args.retain_native_detail:
        natural, retained_rms = retain_native_detail(terrain, natural, args.retain_native_detail)
    if args.local_trunk:
        runoff = local_runoff(terrain)
        _, parent_flow = hand_inflow(terrain, handoff, "corridor")
        if imported_guide is not None:
            shared = np.flatnonzero(np.isin(guide, imported_guide))
            if shared.size and args.respect_valley_grade and terrain.lake.flat[imported_guide[-1]]:
                receiving_level = float(terrain.level.flat[imported_guide[-1]])
                conflict = receiving_level - np.min(natural.flat[guide[int(shared[0]):]])
                if conflict > 2. and receiving_level > natural.flat[guide[-1]] + 2.:
                    native_channel = np.zeros_like(terrain.water)
                    native_channel.flat[guide] = True
                    separation = distance_transform_edt(~native_channel, sampling=terrain.dx)
                    audit = {"receivingLakeLevelM": receiving_level, "maximumNativeConflictM": float(conflict)}
                    try:
                        imported_guide = find_corridor(terrain, natural, reach, shore_clearance=24., width=3100.,
                                                       avoid=separation < 80., cut_limit=args.parent_cut_limit,
                                                       port_slack=args.parent_port_slack)
                    except ValueError:
                        # The two rivers cannot cross at different stages.
                        # Divert the imported flux into the downhill valley.
                        inlet = int(np.flatnonzero(np.isin(imported_guide, guide))[0])
                        if inlet < 2:
                            raise
                        imported_guide = imported_guide[:inlet + 1]
                        captured_at = int(np.flatnonzero(guide == imported_guide[-1])[0])
                        audit["resolution"] = "river capture"
                    else:
                        audit.update(resolution="separate lake approach",
                                     minimumSeparationM=float(separation.flat[imported_guide].min()))
                    local_settings["retainedLowerValley"] = audit
                    shared = np.empty(0, dtype=int)
            if shared.size:
                common = int(shared[0])
                if common < 2:
                    raise ValueError("The shared headwater is already on the parent river.")
                guide = guide[:common + 1]
                shared_station = int(np.flatnonzero(imported_guide == guide[-1])[0])
            # Introduce the specified parent throughflow at its solved inlet.
            # Other external crossings still belong to the wider watershed.
            selected = float(reach[0]["discharge"]) if reach[0]["enters"] else 0.
            runoff.flat[imported_guide[0]] += selected * YEAR / terrain.dx**2
            local_settings["routedParentThroughflowM3s"] = selected
            if args.secondary_planet_inlet is not None:
                secondary_reach = main_reach(handoff, args.secondary_planet_inlet)
                incoming = secondary_reach[0]
                if not incoming["enters"] or incoming["cell"] == reach[0]["cell"]:
                    raise ValueError("The secondary reach must have its own boundary inlet.")
                secondary_guide = find_corridor(terrain, natural, secondary_reach, shore_clearance=24., width=3600.,
                                                cut_limit=args.parent_cut_limit, port_slack=args.parent_port_slack)
                common = np.flatnonzero(np.isin(secondary_guide, imported_guide))
                if not common.size or common[0] < 2:
                    raise ValueError("The secondary inlet has no distinct approach to the main river.")
                secondary_guide = secondary_guide[:common[0] + 1]
                if np.intersect1d(secondary_guide[:-1], guide[:-1]).size:
                    raise ValueError("The secondary inlet crosses the local river before their shared reach.")
                secondary_receiver = int(np.flatnonzero(imported_guide == secondary_guide[-1])[0])
                runoff.flat[secondary_guide[0]] += float(incoming["discharge"]) * YEAR / terrain.dx**2
        traces = [guide] if imported_guide is None else [guide, imported_guide]
        if secondary_guide is not None:
            traces.append(secondary_guide)
        river = route_network(terrain, natural, runoff, .009 * YEAR, paths=traces)
        local_settings["parentBoundaryInflowM3s"] = parent_flow
    else:
        river, _ = route_case(terrain, natural, handoff, "corridor", reach, guide)
        runoff, _ = hand_inflow(terrain, handoff, "corridor")
    evolution = {}
    profile = stations(terrain, natural, guide, river.discharge.reshape(source.shape), args.kind,
                       args.measured_bends, evolution, bankfull_ratio=args.bankfull_ratio,
                       lateral_migration=args.lateral_migration, bend_span=args.bend_span,
                       upstream_skew=args.upstream_skew, joining=shared_station is not None,
                       complete_headwaters=args.full_headwaters, survey_valley=args.survey_valley,
                       bend_maturity=args.bend_maturity, continuous_meanders=args.continuous_bends,
                       bend_reach_variation=args.bend_reach_variation, seat_in_valley=args.seat_in_valley,
                       keep_bends_on_floor=args.keep_bends_on_floor)
    parent_profile = None
    secondary_profile = None
    imported_port = None
    if imported_guide is not None:
        parent_profile = stations(terrain, natural, imported_guide, river.discharge.reshape(source.shape), args.kind,
                                  args.measured_bends, bankfull_ratio=args.bankfull_ratio,
                                  lateral_migration=args.lateral_migration, bend_span=args.bend_span,
                                  upstream_skew=args.upstream_skew, joining=captured_at is not None,
                                  protect_course=args.parent_cut_limit is not None, survey_valley=args.survey_valley,
                                  bend_maturity=args.bend_maturity, continuous_meanders=args.continuous_bends,
                                  bend_reach_variation=args.bend_reach_variation)
        parent_profile["parentRoute"] = True
        parent_profile["parentInletCell"] = reach[0]["cell"]
        if surveyed_stage is not None:
            parent_profile["destLevel"] = surveyed_stage
            parent_profile["stage"] = np.maximum(parent_profile["stage"], surveyed_stage)
            parent_profile["stage"][-1] = surveyed_stage
            parent_profile["authoritativeStage"] = True
            parent_profile["surveyedOutlet"] = True
        if terrain.lake.flat[imported_guide[-1]]:
            level = float(terrain.level.flat[imported_guide[-1]])
            parent_profile["destLevel"] = level
            parent_profile["stage"] = np.maximum(parent_profile["stage"], level)
            parent_profile["stage"][-1] = level
        if shared_station is not None:
            parent_surface = BasinSurface(terrain, natural, parent_profile, 0.)
            parent_profile["receiverStage"] = parent_profile.get("destLevel")
            fit_bank_stage(parent_surface, natural_banks=True)
            parent_profile.pop("receiverStage")
            parent_profile["authoritativeStage"] = True
            parent_arc = float(river.edge_length[imported_guide[:shared_station]].sum())
            position, stage = couple_trunk_to_receiver(profile, parent_profile, parent_arc)
            profile["receiverParent"] = np.bool_(True)
            junction = int(imported_guide[shared_station])
            local_settings["exitSouthEastM"] = position
            local_settings["dischargeAtExitM3s"] = float(river.discharge[guide[-2]] / YEAR)
            local_settings["joinsParent"] = {"stageM": stage, "localQ": local_settings["dischargeAtExitM3s"],
                                             "combinedQ": float(river.discharge[junction] / YEAR)}
        if secondary_guide is not None:
            secondary_profile = stations(terrain, natural, secondary_guide, river.discharge.reshape(source.shape), args.kind,
                                         bankfull_ratio=args.bankfull_ratio, lateral_migration=args.lateral_migration,
                                         bend_span=args.bend_span, upstream_skew=args.upstream_skew, joining=True,
                                         protect_course=True, continuous_meanders=args.continuous_bends,
                                         bend_reach_variation=args.bend_reach_variation)
            secondary_arc = float(river.edge_length[imported_guide[:secondary_receiver]].sum())
            position, stage = couple_trunk_to_receiver(secondary_profile, parent_profile, secondary_arc)
            secondary_profile.update(parentRoute=True, receiverParent=True, parentInletCell=secondary_reach[0]["cell"],
                                     receiverParentInlet=reach[0]["cell"])
            local_settings["secondaryThroughflow"] = {
                "planetInletCell": secondary_reach[0]["cell"], "planDischargeM3s": secondary_reach[0]["discharge"],
                "inletSouthEastM": secondary_profile["path"][0].tolist(), "joinSouthEastM": position,
                "receivingStageM": stage, "flowAtJoinM3s": float(river.discharge[secondary_guide[-2]] / YEAR),
                "combinedDischargeM3s": float(river.discharge[secondary_guide[-1]] / YEAR),
                "parentOutletDischargeM3s": float(reach[-1]["discharge"]),
            }
        cell = int(imported_guide[-1])
        terminal = parent_profile["path"][-1]
        entry = parent_profile["path"][0]
        imported_port = {
            "parentDischargeM3s": float(reach[0]["discharge"]) if reach[0]["enters"] else 0.,
            "terminalDischargeM3s": float(parent_profile["q"][-1]),
            "terminalSouthEastM": terminal.tolist(),
            "headSouthEastM": entry.tolist(),
            "parentInletOffsetM": float(np.linalg.norm(np.asarray(reach[0]["a"][::-1]) - entry)),
            "parentTerminalErrorM": float(np.linalg.norm(np.asarray(reach[-1]["b"][::-1]) - terminal)),
            "atLake": bool(terrain.lake.flat[cell]),
            "atSea": bool(terrain.ocean.flat[cell]),
        }
    surface = BasinSurface(terrain, natural, profile, args.floor_strength, gradual_shores=args.gradual_shores,
                           point_bars=args.point_bars, soft_trunk_banks=args.soft_trunk_banks,
                           graded_lake_containment=args.graded_lake_containment)
    if args.floor_smoothing:
        surface.prepare_floodplain(args.floor_smoothing)
    lowering = fit_bank_stage(surface, args.natural_banks) if args.fit_bank_stage else 0.
    if captured_at is not None:
        local_arc = float(river.edge_length[guide[:captured_at]].sum())
        position, stage = couple_trunk_to_receiver(parent_profile, profile, local_arc)
        imported_port.update(terminalSouthEastM=position, parentTerminalErrorM=None,
                             destination="captured by local valley", receivingStageM=stage)
        local_settings["retainedLowerValley"]["combinedQ"] = float(river.discharge[guide[captured_at]] / YEAR)
        local_settings["dischargeAtExitM3s"] = float(river.discharge[guide[-1]] / YEAR)
    owned = imported_guide if secondary_guide is None else np.r_[imported_guide, secondary_guide]
    tributaries = feeders(terrain, natural, river, guide, profile, args.feeder_flow,
                          owned=owned) if args.feeder_flow > 0 else []
    feeder_count = len(tributaries)
    if parent_profile is not None:
        tributaries.append(parent_profile)
    if secondary_profile is not None:
        tributaries.append(secondary_profile)
    outlets, merged_feeders = [], []
    if args.lake_outlets:
        spillways, outlets = outlet_routes(terrain, natural, runoff, profile, args.lake_outlets,
                                          wet_season=args.wet_season,
                                          parent=parent_profile if args.route_outlets_to_parent else None,
                                          additional_parents=(secondary_profile,) if args.route_outlets_to_parent else ())
        for outlet in outlets:
            if outlet.get("destination") == "domain":
                outlet["parentExit"] = parent_exit_match(handoff, outlet["terminalSouthEastM"])
        if args.merge_spill_feeders:
            compatible, merged_feeders = merge_spill_feeders(terrain, tributaries[:feeder_count], spillways)
            tributaries = tributaries[feeder_count:] + compatible
        else:
            tributaries.extend(spillways)
    alluvium = None
    if args.aggrade_backwaters:
        natural, alluvium = aggrade_backwaters(terrain, natural, [profile, *tributaries],
                                               transport_distance=args.sediment_runout, gradual_shores=args.gradual_shores,
                                               seed_overbank=args.stage_linked_deposition)
        alluvium["transportDistanceM"] = args.sediment_runout or None
        alluvium["stageLinkedDeposition"] = args.stage_linked_deposition
        surface = BasinSurface(terrain, natural, profile, args.floor_strength, gradual_shores=args.gradual_shores,
                               point_bars=args.point_bars, soft_trunk_banks=args.soft_trunk_banks,
                               graded_lake_containment=args.graded_lake_containment)
        if args.floor_smoothing:
            surface.prepare_floodplain(args.floor_smoothing)
    spillway_movement = relax_alluvial_spillways(terrain, natural, tributaries) if args.soften_alluvial_spillways else None
    gully_status = None
    if args.connect_gullies:
        natural, added, gully_status = connect_front(terrain, natural, profile, tributaries,
                                                     local_runoff(terrain), process_half)
        tributaries.extend(added)
    oxbows, bars = [], 0.
    if evolution and (evolution["cutoffs"] or evolution["history"]):
        natural, oxbows, bars = migration_landforms(terrain, natural, profile, evolution)
    repair_branches = args.connect_gullies or args.natural_banks or args.lake_outlets is not None
    branch_fit = fit_branch_stages(surface, tributaries, args.natural_banks) if args.fit_bank_stage and repair_branches else []
    if args.connect_gullies:
        protected = (terrain.floor > terrain.sea) & ~terrain.water if args.relax_tributary_banks else None
        if protected is not None and protected.any():
            bank_distance, bank_cells = distance_transform_edt(~protected, sampling=terrain.dx, return_indices=True)
            bank_level = terrain.floor[tuple(bank_cells)]
        else:
            bank_distance = None
        for i, fit in enumerate(branch_fit):
            branch = tributaries[i]
            if branch.get("join") is None or branch.get("srcLevel") is not None or fit["receivingBankConflictM"] <= .45:
                continue
            downgrade = branch["stage"][-1] - fit["receivingBankConflictM"]
            alternative = lower_confluence(terrain, natural, profile, branch, downgrade,
                                           cut_limit=args.confluence_cut_limit)
            if alternative is None:
                continue
            variant = fit_branch_stages(surface, [alternative], args.natural_banks)[0]
            movement = 0.
            if bank_distance is not None and variant["receivingBankConflictM"] < fit["receivingBankConflictM"]:
                shifted, shift = give_tributary_bank_room(surface, alternative, bank_distance, bank_level)
                if shift > .1:
                    room_fit = fit_branch_stages(surface, [shifted], args.natural_banks)[0]
                    if room_fit["receivingBankConflictM"] <= variant["receivingBankConflictM"] + .05:
                        alternative, variant, movement = shifted, room_fit, shift
            if variant["receivingBankConflictM"] < fit["receivingBankConflictM"]:
                tributaries[i] = alternative
                branch_fit[i] = {**variant, "lowerConfluence": True, "formerConflictM": fit["receivingBankConflictM"],
                                 "plannedBankRelocationM": movement}
    if args.plunge_pools:
        deepen_spillway_pools(tributaries)
    captures = capture_minor_courses(profile, tributaries, meet_at_banks=args.meet_at_banks) if args.capture_crossings else None
    if repair_branches:
        for branch in tributaries:
            branch["gradedBanks"] = bool(branch.get("drawsWater", True))
    if tributaries or lowering > 0 or gully_status or oxbows or bars > 0:
        updated = BasinSurface(terrain, natural, profile, args.floor_strength, [*tributaries, *oxbows],
                               gradual_shores=args.gradual_shores, point_bars=args.point_bars,
                               soft_trunk_banks=args.soft_trunk_banks,
                               graded_lake_containment=args.graded_lake_containment)
        if lowering > 0 and args.floor_smoothing:
            updated.prepare_floodplain(args.floor_smoothing)
        else:
            updated.floor_offset = surface.floor_offset
        surface = updated
    n = round(min(handoff["half"], args.view_width // 2) / args.spacing)
    area = np.arange(-n, n+1) * args.spacing
    ground, stage, wet, valid, distance, q = field_grid(surface, area, area)
    def climate_sample(values):
        index = np.rint(area/terrain.dx + (len(source)-1)/2).astype(np.intp)
        return values[np.ix_(index, index)]
    climate = tuple(climate_sample(terrain.samples[:, :, i]) for i in (6, 5, 7))
    render = render_asset(args.output, "proto", climate_sample(source), climate_sample(terrain.level),
                          climate_sample(terrain.water), *climate, args.spacing, width=args.view_width)
    result = render_asset(args.output, "field", ground, stage, wet, *climate, args.spacing, width=args.view_width)
    close = close_views(args.output, surface, ground, args.spacing, n*2*args.spacing) if args.close_views else {}
    floor_render = None
    shore_surveys = []
    if args.river_field_input:
        field_path = args.output / "naturalForField.f32"
        floor_render = write_field_ground(field_path, surface, handoff["half"], args.natural_pitch)
        if args.shore_survey:
            shore_surveys = apply_shore_surveys(field_path, floor_render, terrain, args.shore_survey)
    if reference is not None:
        previous = render_asset(args.output, "archive", climate_sample(reference), climate_sample(terrain.level),
                                climate_sample(terrain.water), *climate, args.spacing, width=args.view_width)
    # Clip extraction comes after a single canonical path and bake. Height,
    # water level and the wet mask come from the same field at any mesh pitch.
    mask = wet & valid
    _, water_stage, trunk_wet, _, _, _ = surface.evaluate(profile["path"])
    branch_stations = []
    for reach in tributaries:
        if not reach.get("drawsWater", True):
            continue
        h, w, present, _, _, _ = surface.evaluate(reach["path"])
        branch_stations.append({"tested": len(h), "dry": int(np.count_nonzero(~present)),
                                "stageIncreases": int(np.count_nonzero(np.diff(w) > .045))})
    dry = ~wet
    slopes = np.degrees(np.arctan(np.hypot(*np.gradient(gaussian_filter(ground, 12 / args.spacing), args.spacing))))
    measures = {"wetTrunkStations": [int(trunk_wet.sum()), len(trunk_wet)],
                "stageIncreases": int(np.count_nonzero(np.diff(water_stage) > 1e-5)),
                "trunkLengthM": float(np.linalg.norm(np.diff(profile["path"], axis=0), axis=1).sum()),
                "tracedLengthM": float(profile["s"][-1]),
                "bankStageLoweringM": lowering,
                "shallowestWetDepthM": float((stage[mask] - ground[mask]).min(initial=np.inf)),
                "width10to90M": np.percentile(2 * profile["half_water"], [10, 90]).tolist(),
                "heightAboveWaterAtDryBankP50M": float(np.median(ground[dry & valid] - stage[dry & valid])),
                "landUnder5": float(np.mean(slopes[dry] < 5)), "landOver35": float(np.mean(slopes[dry] > 35)),
                "window": check_windows(surface), "joinedTributaries": len(tributaries),
                "tributaryLengthM": sum(float(np.linalg.norm(np.diff(b["path"], axis=0), axis=1).sum())
                                         for b in tributaries),
                "authoredWater": author_check(surface, min(len(source)//2, 4096//terrain.dx))}
    if outlets:
        measures["lakeOutlets"] = outlets
    if args.merge_spill_feeders:
        measures["mergedSpillFeeders"] = merged_feeders
    if captures is not None:
        measures["capturedCourses"] = captures
    if alluvium is not None:
        measures["backwaterSediment"] = alluvium
    if spillway_movement is not None:
        measures["alluvialSpillwayMovementM"] = spillway_movement
    if retained_rms is not None:
        measures["retainedNativeDetailRmsM"] = retained_rms
    if branch_fit:
        measures["branchStageFit"] = branch_fit
        measures["branchStationChecks"] = branch_stations
    if local_settings is not None:
        if not local_settings["atOcean"] and "joinsParent" not in local_settings:
            local_settings["parentExit"] = parent_exit_match(handoff, local_settings["exitSouthEastM"])
        measures["localTrunk"] = local_settings
    if imported_port is not None:
        measures["importedThroughflow"] = imported_port
    if gully_status is not None:
        measures["frontGullies"] = gully_status
    if evolution:
        measures["migrationCutoffs"] = len(evolution["cutoffs"])
        measures["migrationHistoryFrames"] = len(evolution["history"])
        measures["oxbows"] = len(oxbows)
        measures["scrollBarDepositM3"] = bars
        for key, lines in evolution.items():
            np.savez(args.output / f"{key}.npz", **{f"line{i}": a for i, a in enumerate(lines)})
    metadata = {"site": terrain.meta["name"], "siteId": terrain.meta["id"], "biome": terrain.meta["biome"],
                "radius": terrain.meta["radius"], "series": {"proto": {"render": render}, "field": {"render": result}, **close},
                "settings": {"kind": args.kind, "floorStrength": args.floor_strength, "upland": args.upland,
                             "floorSmoothingM": args.floor_smoothing, "minimumTributaryFlowM3s": args.feeder_flow,
                             "bankfullRatio": args.bankfull_ratio, "gradualShores": args.gradual_shores,
                             "regionalSmoothingM": args.regional_smoothing_m,
                             "lateralMigration": args.lateral_migration, "pointBars": args.point_bars,
                             "bendSpanChannelWidths": args.bend_span,
                             "upstreamSkew": args.upstream_skew,
                             "retainNativeDetail": args.retain_native_detail},
                "runArguments": {key: value for key, value in vars(args).items()
                                 if key != "shore_survey" and value is not None and not isinstance(value, Path)},
                "measures": measures, "seconds": time.monotonic() - start}
    if args.view_width > 8192:
        metadata["overviewWidth"] = args.view_width
    if args.lake_outlets:
        metadata["settings"]["lakeOutlets"] = args.lake_outlets
        metadata["settings"]["wetSeason"] = args.wet_season
        metadata["settings"]["mergeSpillFeeders"] = args.merge_spill_feeders
        metadata["settings"]["plungePools"] = args.plunge_pools
    if args.local_trunk:
        metadata["settings"]["preferHeadwaters"] = args.prefer_headwaters
        if args.trunk_origin_m is not None:
            metadata["settings"]["trunkOriginSouthEastM"] = args.trunk_origin_m
        if args.full_headwaters:
            metadata["settings"]["fullHeadwaters"] = True
        if args.respect_valley_grade:
            metadata["settings"]["respectValleyGrade"] = True
    if args.planet_reach_cell is not None:
        metadata["settings"]["planetReachCell"] = args.planet_reach_cell
    if args.parent_cut_limit is not None:
        metadata["settings"]["parentExcavationLimitM"] = args.parent_cut_limit
        metadata["settings"]["parentPortSlackM"] = args.parent_port_slack
    if args.connect_gullies:
        metadata["settings"]["connectGullies"] = True
    if args.natural_banks:
        metadata["settings"]["naturalBanks"] = True
    if args.refine_years:
        metadata["settings"].update(refineYears=args.refine_years, refineStepYears=args.refine_step)
        metadata["settings"]["refineRockFaces"] = args.refine_rock_faces
        metadata["settings"]["refineIrregular"] = args.refine_irregular
    if reference is not None:
        metadata["series"]["archive"] = {"render": previous}
    if archive_run is not None:
        metadata["uplandProcess"] = archive_run
    if floor_render is not None:
        metadata["fieldGround"] = floor_render
    inputs = {"source": args.sample, "sourceMetadata": args.sample.with_suffix(".json"),
              "planetHandoff": args.handoff, "upland": args.archive, "uplandSampleMetadata":
              args.archive_core_sample.with_suffix(".json") if args.archive_core_sample else None,
              "regionalBake": args.regional_bake, "observedRiver": args.measured_bends,
              "spillDomain": args.spill_domain, "surveyedParentRoute": args.surveyed_parent_route}
    metadata["inputs"] = {}
    for role, path in inputs.items():
        if path is not None:
            with path.open("rb") as data:
                metadata["inputs"][role] = {"file": path.name, "sha256": hashlib.file_digest(data, "sha256").hexdigest()}
    if shore_surveys:
        metadata["inputs"]["shoreSurveys"] = shore_surveys
    shape = {key: value.tolist() for key, value in profile.items()}
    branches = [{k: v.tolist() if isinstance(v, (np.ndarray, np.generic)) else v for k, v in b.items()} for b in tributaries]
    (args.output / "stations.json").write_text(json.dumps(
        {"site": terrain.meta, "feeders": branches, **shape}, separators=(",", ":")))
    np.savez(args.output / "natural.npz", height=natural.astype("<f4"), stage=terrain.level, wet=terrain.water)
    (args.output / "metrics.json").write_text(json.dumps(metadata, indent=2) + "\n")
    print(json.dumps(measures))


if __name__ == "__main__":
    main()
