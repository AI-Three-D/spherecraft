"""Offline landscape reference using Fastscapelib and Landlab research components."""
import argparse
from dataclasses import dataclass
import json
from pathlib import Path
import resource
import sys
import time

import fastscapelib as fs
import numpy as np
from scipy.ndimage import binary_dilation, gaussian_filter, map_coordinates
from scipy.sparse import csr_matrix, diags, triu
from scipy.sparse.linalg import spsolve_triangular
from scipy.spatial import Delaunay, cKDTree

from forcing import Forcing, STORM_YEARS, StormHistory, layer_factor
from hydraulic_grid import HydraulicGrid, discharge_per_width
from process_mesh import blue_noise_points, projected_jitter_points


def _reject_unsupported_change_limits(terrain,process):
    # These reference solvers do not yet enforce a raster bound on their
    # internal mesh/soil state, even if their final raster can be clamped.
    if hasattr(terrain,'max_cut') and (np.isfinite(terrain.max_cut[terrain.active]).any() or
                                        np.isfinite(terrain.max_fill[terrain.active]).any()):
        raise ValueError(f'{process} cannot enforce finite terrain-change limits internally')


@dataclass
class Terrain:
    path: Path
    inherited_texture: float = 0.
    paleouplift: float = 0.
    massif_growth: float = 0.
    duration: float = 1.
    forcing: Forcing = Forcing()

    def __post_init__(self):
        self.meta = json.loads(self.path.with_suffix(".json").read_text())
        if any(self.meta.get("originSouthEastM", [0, 0])):
            raise ValueError("A displaced survey is a shoreline input, not a centred erosion domain.")
        n, self.dx = self.meta["size"], self.meta["spacing"]
        self.samples = np.memmap(self.path, dtype="<f4", mode="r", shape=(n, n, 13))
        raw, authored, lake_level, rel, lake_id, humidity, _, _, convergence, basalt, granite, sedimentary, _ = (
            np.moveaxis(self.samples, -1, 0)
        )
        shore = np.clip((rel.astype(float) - 1.02) / .22, 0, 1)
        shore = np.where(lake_id >= 0, 1 - shore**2 * (3 - 2 * shore), 0)
        self.base = raw * (1 - shore) + authored * shore
        if self.inherited_texture:
            # Reuse only the short-scale component of the game's existing relief.
            residual = authored.astype(float) - raw
            texture = residual - gaussian_filter(residual, 90 / self.dx)
            self.base += (1 - shore) * np.clip(texture, -1, 1) * self.inherited_texture
        self.sea = self.meta["seaLevel"]
        self.ocean = authored <= self.sea
        self.lake = (lake_id >= 0) & (rel < 1) & (authored < lake_level) & ~self.ocean
        self.water = self.lake | self.ocean
        self.base[self.water] = authored[self.water]
        self.level = np.where(self.lake, lake_level, self.sea)
        self.rim = np.zeros_like(self.water)
        self.rim[[0, -1], :] = self.rim[:, [0, -1]] = True
        self.active = ~(self.rim | self.water)
        self.floor = np.where((lake_id >= 0) & (rel < 1), np.maximum(self.sea, lake_level), self.sea)
        wetness = np.clip((humidity.astype(float) - .23) / .56, 0, 1)
        self.rain = .25 + 1.5 * wetness**2 * (3 - 2 * wetness)
        self.rain[self.ocean | self.rim] = 0
        hardness = .73 * basalt + .86 * granite + .30 * sedimentary
        self.erodibility = 1.35 - hardness.astype(float)
        self.uplift = .00028 * convergence.astype(float)
        self.strata_offset = self.strata_strength = None
        self.relief = self.creep_scale = self.critical_slope = None
        if self.paleouplift or self.massif_growth:
            broad = gaussian_filter(raw.astype(float), 700 / self.dx) - self.sea
            massif = np.maximum(broad - 1400, 0)
            self.uplift += self.paleouplift * np.clip((broad - 750) / 2250, 0, 1)
            # In this control the broad mountain grows during the simulation.
            # The agreed lake elevations and the sampled terrain outside the massif stay fixed.
            missing = (1 - shore) * np.minimum(massif * self.massif_growth, np.maximum(self.base - self.floor, 0))
            self.base[~self.water] -= missing[~self.water]
            self.uplift += missing / self.duration
        if self.forcing.geology or self.forcing.initial_relief or self.forcing.uplift_contrast or self.forcing.regional_transport:
            self.forcing.apply(self, raw, sedimentary)
        self.uplift[~self.active] = 0

    def constrain(self, height):
        dry = self.active
        height[dry] = np.maximum(height[dry], self.floor[dry] + .01)
        height[self.water] = self.base[self.water]

    def lake_footprint_changes(self, height):
        _, _, level, containment, lake_id, *_ = np.moveaxis(self.samples, -1, 0)
        footprint = (lake_id >= 0) & (containment < 1) & (height < level) & ~self.ocean
        return int(np.count_nonzero(self.lake != footprint))


class Fastscape:
    def __init__(self, terrain, k, diffusivity, slope_exponent, channel_discharge=0.):
        self.terrain = terrain
        self.channel_discharge = channel_discharge
        self.height = terrain.base.copy()
        grid = self.grid = fs.RasterGrid(terrain.base.shape, [terrain.dx] * 2, fs.NodeStatus.FIXED_VALUE)
        self.graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.MultiFlowRouter(slope_exponent)])
        self.graph.base_levels = np.flatnonzero(terrain.rim | terrain.ocean)
        k_at_node = np.where(terrain.active, k * terrain.erodibility, 0)
        self.incision = fs.SPLEroder(self.graph, k_at_node, .5, 1.)
        self.k_at_node = k_at_node if terrain.strata_offset is not None else None
        self.rock_uplift = np.zeros_like(self.height) if self.k_at_node is not None else None
        self.hillslopes = fs.DiffusionADIEroder(grid, diffusivity)
        self.routing_surface = self.height.copy()
        self.corrections = 0

    def route(self):
        self.routing_surface[:] = self.height
        self.routing_surface[self.terrain.water] = self.terrain.level[self.terrain.water]
        self.graph.update_routes(self.routing_surface)

    def advance(self, dt, runoff):
        t = self.terrain
        rise = dt * t.uplift
        previous = self.height.copy() if self.k_at_node is not None else None
        self.height += rise
        t.constrain(self.height)
        self.route()
        q = self.graph.accumulate(runoff)
        if self.channel_discharge:
            np.maximum(q - self.channel_discharge, 0, out=q)
        if self.k_at_node is not None:
            self.rock_uplift += self.height-previous
            z = self.routing_surface - self.rock_uplift
            self.incision.k_coef = self.k_at_node * layer_factor(z, t.strata_offset, t.strata_strength)
        cut = self.incision.erode(self.routing_surface, q, dt)
        self.corrections += int(self.incision.n_corr)
        self.height[t.active] -= cut[t.active]
        surface = np.where(t.water, t.level, self.height)
        creep = self.hillslopes.erode(surface, dt)
        self.height[t.active] -= creep[t.active]
        t.constrain(self.height)


class IrregularFastscape:
    def __init__(self, terrain, k, diffusivity, slope_exponent, rock_failure=0., incision_threshold=0.,
                 channel_discharge=0., *, routing="multiple", incision_width=0., incision_support=0.,
                 hydraulic_spacing=0., match_hydraulic_cut=False, mesh_sampling="jittered"):
        _reject_unsupported_change_limits(terrain,'irregular Fastscape')
        self.terrain = terrain
        self.has_channel_threshold = bool(np.any(channel_discharge))
        self.incision_width = incision_width
        self.incision_support = incision_support
        self.hydraulics = (HydraulicGrid(terrain, hydraulic_spacing, k, slope_exponent, incision_width, incision_support)
                           if hydraulic_spacing else None)
        self.match_hydraulic_cut = match_hydraulic_cut
        self.hydraulic_transfer = None
        self.height = terrain.base.copy()
        n = terrain.base.shape[0]
        y, x = np.indices((n, n))
        self.raster_points = np.column_stack((x.ravel(), y.ravel())).astype(float)
        # Keep authored water and its immediate shore on their exact sample sites.
        shore = binary_dilation(terrain.water, iterations=2)
        preserve = terrain.rim | shore
        random = np.random.default_rng(30241)
        self.isotropic = mesh_sampling == "blue-noise"
        self.runoff_nodes = None
        if self.isotropic:
            points = blue_noise_points(self.raster_points, preserve, n)
            xy = np.rint(points).astype(int)
            raster_ids = xy[:, 1] * n + xy[:, 0]
        elif mesh_sampling == "projection-jittered":
            points = projected_jitter_points(self.raster_points, preserve, n, terrain.dx,
                                              getattr(terrain, "meta", {}))
            raster_ids = np.arange(len(points))
        else:
            points = self.raster_points.copy()
            movable = ~preserve.ravel()
            points[movable] += random.uniform(-.38, .38, size=(movable.sum(), 2))
            raster_ids = np.arange(len(points))
        self.mesh = mesh = Delaunay(points)
        self.projection = None
        # Fastscape hashes an edge by XOR-ing node IDs. Consecutive raster IDs
        # collide heavily, so shuffle IDs before constructing the same mesh.
        node_order = random.permutation(len(points))
        self.point_to_node = np.argsort(node_order)
        self.mesh_to_raster = raster_ids[node_order]
        self.rim = terrain.rim.ravel()[self.mesh_to_raster]
        self.water = terrain.water.ravel()[self.mesh_to_raster]
        self.fixed = self.water | self.rim
        self.level = terrain.level.ravel()[self.mesh_to_raster][self.water]
        self.bed = terrain.base.ravel()[self.mesh_to_raster][self.water]
        self.floor = terrain.floor.ravel()[self.mesh_to_raster]
        triangles = self.point_to_node[mesh.simplices]
        metres = points[node_order] * terrain.dx
        self.grid = grid = fs.TriMesh(metres, triangles)
        router = fs.SingleFlowRouter() if routing == "steepest" else fs.MultiFlowRouter(slope_exponent)
        ocean = terrain.ocean.ravel()[self.mesh_to_raster]
        if not self.hydraulics:
            self.graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), router])
            self.graph.base_levels = np.flatnonzero(self.rim | ocean)
        query = points[node_order].T[::-1]
        self.channel_discharge = (map_coordinates(channel_discharge, query, order=1)
                                  if np.ndim(channel_discharge) else channel_discharge)
        self.rain = map_coordinates(terrain.rain, query, order=1)
        self.sample_positions = query
        self.uplift = map_coordinates(terrain.uplift, query, order=1)
        self.surface = map_coordinates(terrain.base, query, order=1)
        strength = map_coordinates(terrain.erodibility, query, order=1)
        self.critical_slope = None if terrain.critical_slope is None else map_coordinates(terrain.critical_slope, query, order=1)
        self.creep_scale = None if terrain.creep_scale is None else map_coordinates(terrain.creep_scale, query, order=1)
        self.k_at_node = k * strength
        self.k_at_node[self.water] = 0
        self.incision = fs.SPLEroder(self.graph, self.k_at_node, .5, 1.) if not self.hydraulics else None
        self.incision_threshold = incision_threshold
        self.strata_offset = self.strata_strength = None
        if terrain.strata_offset is not None:
            self.strata_offset = map_coordinates(terrain.strata_offset, query, order=1)
            self.strata_strength = map_coordinates(terrain.strata_strength, query, order=1)
        self.rock_uplift = np.zeros_like(self.surface) if self.strata_offset is not None else None
        self.age = 0
        self.corrections = 0
        self.areas = grid.nodes_areas()
        self.node_width = np.sqrt(self.areas) if incision_width else None
        self.failure = None
        self.creep, self.stable_dt = self.make_creep(metres, triangles, diffusivity, rock_failure, strength)

    def make_creep(self, points, triangles, diffusivity, rock_failure, strength):
        # Piecewise linear finite-element Laplacian with lumped nodal masses.
        # Delaunay triangulation gives nonnegative interior cotangent weights.
        a, b, c = (points[triangles[:, i]] for i in range(3))
        u, v = b - a, c - a
        double_area = np.abs(u[:, 0] * v[:, 1] - u[:, 1] * v[:, 0])
        masses = np.bincount(triangles.ravel(), np.repeat(double_area / 6, 3), minlength=points.shape[0])
        left, right, weights = [], [], []
        for i, j, k in ((0, 1, 2), (1, 2, 0), (2, 0, 1)):
            a, b, c = (points[triangles[:, index]] for index in (i, j, k))
            left.append(triangles[:, j])
            right.append(triangles[:, k])
            weights.append(.5 * np.sum((b - a) * (c - a), axis=1) / double_area)
        rows, cols = np.concatenate(left), np.concatenate(right)
        weights = np.concatenate(weights)
        edges = csr_matrix((weights, (rows, cols)), shape=(points.shape[0], points.shape[0]))
        edges = edges + edges.T
        mobility = np.where(self.fixed, 0, 1 / masses)
        if rock_failure:
            undirected = triu(edges, 1, format="coo")
            keep = (undirected.data > 0) & ~(self.fixed[undirected.row] & self.fixed[undirected.col])
            a, b = undirected.row[keep], undirected.col[keep]
            length = np.linalg.norm(points[a] - points[b], axis=1)
            # Strong rock supports a steeper slope than fractured material.
            limit = np.clip(1.55 - .48 * (strength[a] + strength[b]) / 2, .72, 1.48)
            if self.critical_slope is not None:
                limit = (self.critical_slope[a] + self.critical_slope[b]) / 2
            self.failure = (a, b, length * limit, rock_failure * undirected.data[keep], mobility)
        if self.creep_scale is not None:
            scaled = edges.tocoo()
            weights = .5 * (self.creep_scale[scaled.row] + self.creep_scale[scaled.col])
            edges = csr_matrix((weights * scaled.data, (scaled.row, scaled.col)), shape=edges.shape)
        # Remove fixed-node rows. Only convex hull edges can have negative weights,
        # and both nodes of any such edge are fixed.
        edges = (diags(np.where(self.fixed, 0, diffusivity / masses)) @ edges).tocsr()
        if np.min(edges.data, initial=0) < -1e-10:
            raise RuntimeError("Non-Delaunay active edge in the irregular hillslope mesh.")
        rates = np.asarray(edges.sum(axis=1)).ravel()
        bound = rates.max()
        if self.failure is not None:
            a, b, _, conductance, _ = self.failure
            slip = np.bincount(a, conductance, rates.size) + np.bincount(b, conductance, rates.size)
            bound = np.max(rates + slip * mobility)
        return edges - diags(rates), .8 / max(bound, 1e-30)

    def update_rain(self):
        self.rain[:] = map_coordinates(self.terrain.rain, self.sample_positions, order=1)

    def erodibility(self, q):
        k = self.k_at_node
        if self.strata_offset is not None:
            z = self.surface - self.rock_uplift
            k = k * layer_factor(z, self.strata_offset, self.strata_strength)
        if self.incision_threshold:
            graph = self.graph.impl()
            counts = graph.receivers_count
            slope = np.zeros_like(q)
            for slot in range(counts.max()):
                nodes = np.flatnonzero(counts > slot)
                receiver = graph.receivers[nodes, slot]
                distance = np.maximum(graph.receivers_distance[nodes, slot], 1)
                grade = (self.surface[nodes] - self.surface[receiver]) / distance
                slope[nodes] = np.maximum(slope[nodes], grade)
            power = np.sqrt(q) * slope
            k = k * np.maximum(0, 1 - self.incision_threshold / np.maximum(power, 1e-12))
        return k

    def incision_cut(self, dt, runoff):
        if self.hydraulics:
            if self.match_hydraulic_cut:
                cut = self.matched_cut(dt, runoff)
            else:
                cut = self.hydraulics.incision(self.project(self.surface), self.terrain.rain,
                                               runoff - self.terrain.rain, self.age, dt, self.sample_positions)
            cut[self.fixed] = 0
            self.corrections += int(self.hydraulics.eroder.n_corr)
            return cut
        routing_surface = self.surface
        if self.incision_support:
            raster = self.project(self.surface)
            smoothed = gaussian_filter(raster, self.incision_support / self.terrain.dx)
            routing_surface = map_coordinates(smoothed, self.sample_positions, order=1)
            routing_surface[self.fixed] = self.surface[self.fixed]
        self.graph.update_routes(routing_surface)
        q = self.graph.accumulate(self.rain + self.external_rain(runoff))
        if self.incision_width:
            # Use discharge per metre of flow width. Sheets span the control
            # volume. Established channels have a hydraulic width set by
            # discharge, independent of the width of a mesh node.
            q = discharge_per_width(q, self.node_width, self.incision_width)
        if self.incision_support:
            # Average the width-normalized forcing over a fixed physical scale,
            # so the incision step cannot follow single-cell fluctuations.
            smoothed = gaussian_filter(self.project(q), self.incision_support / self.terrain.dx)
            q = map_coordinates(smoothed, self.sample_positions, order=1)
        self.apply_channel_discharge(q)
        if self.strata_offset is not None or self.incision_threshold:
            self.incision.k_coef = self.erodibility(q)
        cut = self.incision.erode(routing_surface, q, dt)
        if self.incision_support:
            smoothed = gaussian_filter(self.project(cut), self.incision_support / self.terrain.dx)
            cut = map_coordinates(smoothed, self.sample_positions, order=1)
            cut[self.fixed] = 0
        self.corrections += int(self.incision.n_corr)
        return cut

    def apply_channel_discharge(self, q):
        if self.has_channel_threshold:
            np.maximum(q - self.channel_discharge, 0, out=q)

    def external_rain(self, runoff):
        if runoff is self.terrain.rain:
            return 0.
        added = (runoff - self.terrain.rain).ravel()
        if self.isotropic:
            if self.runoff_nodes is None:
                nodes = cKDTree(self.sample_positions.T)
                _, self.runoff_nodes = nodes.query(self.raster_points[:, ::-1])
            added = np.bincount(self.runoff_nodes, weights=added, minlength=len(self.areas))
        else:
            added = added[self.mesh_to_raster]
        return added * self.terrain.dx**2 / self.areas

    def matched_cut(self, dt, runoff):
        hydro = self.hydraulics
        if self.hydraulic_transfer is None:
            self.prepare_projection()
            nodes, weights = self.projection
            samples = np.arange(self.surface.size).reshape(self.height.shape)[hydro.sample].ravel()
            self.hydraulic_transfer = (nodes[samples], weights[samples], self.sample_positions / hydro.stride)
        nodes, weights, positions = self.hydraulic_transfer

        def restrict(values):
            return np.einsum("ij,ij->i", weights, values[nodes]).reshape(hydro.k.shape)

        requested = hydro.metric_cut(restrict(self.surface), self.terrain.rain, runoff - self.terrain.rain,
                                     self.age, dt)
        requested[~hydro.active] = 0
        correction = requested.copy()
        for _ in range(5):
            actual = map_coordinates(correction, positions, order=1)
            np.maximum(actual, 0, out=actual)
            actual[self.fixed] = 0
            error = requested - restrict(actual)
            correction[hydro.active] += error[hydro.active]
        return actual

    def advance(self, dt, runoff):
        self.age += dt
        rise = dt * self.uplift
        self.surface += rise
        if self.rock_uplift is not None:
            self.rock_uplift += rise
        self.surface[self.rim] = self.height.ravel()[self.mesh_to_raster[self.rim]]
        self.surface[self.water] = self.level
        self.surface -= self.incision_cut(dt, runoff)
        steps = max(1, int(np.ceil(dt / self.stable_dt)))
        for _ in range(steps):
            rate = self.creep @ self.surface
            if self.failure is not None:
                a, b, limit, conductance, mobility = self.failure
                relief = self.surface[a] - self.surface[b]
                flux = conductance * np.sign(relief) * np.maximum(0, np.abs(relief) - limit)
                moved = np.bincount(b, flux, rate.size) - np.bincount(a, flux, rate.size)
                rate += mobility * moved
            self.surface += (dt / steps) * rate
        np.maximum(self.surface, self.floor + .01, out=self.surface)
        self.surface[self.water] = self.bed

    def prepare_projection(self):
        if self.projection is None:
            indexes = self.mesh.find_simplex(self.raster_points)
            if np.any(indexes < 0):
                raise RuntimeError("The irregular mesh misses raster sample points.")
            transform = self.mesh.transform[indexes]
            uv = np.einsum("nij,nj->ni", transform[:, :2], self.raster_points - transform[:, 2])
            weights = np.column_stack((uv, 1 - uv.sum(axis=1)))
            nodes = self.point_to_node[self.mesh.simplices[indexes]]
            self.projection = (nodes, weights)

    def project(self, values):
        self.prepare_projection()
        nodes, weights = self.projection
        return np.einsum("ij,ij->i", weights, values[nodes]).reshape(self.terrain.base.shape)

    def raster_surface(self):
        height = self.project(self.surface)
        self.terrain.constrain(height)
        return height


class SpaceDrainage:
    """Supply Landlab's public D8 flow fields from Fastscape's compiled router."""

    def __init__(self, grid, terrain):
        raster = self.raster = fs.RasterGrid(terrain.base.shape, [terrain.dx] * 2, fs.NodeStatus.FIXED_VALUE)
        self.graph = fs.FlowGraph(raster, [fs.PFloodSinkResolver(), fs.SingleFlowRouter()])
        self.graph.base_levels = np.flatnonzero(terrain.rim | terrain.ocean)
        self.nodes = np.arange(grid.number_of_nodes)
        n = terrain.base.shape[1]
        offsets = (1, n, -1, -n, n + 1, n - 1, -n - 1, -n + 1)
        self.direction = np.full(2 * n + 3, -1, dtype=np.int8)
        self.direction[np.asarray(offsets) + n + 1] = np.arange(8)
        self.links_at_node = grid.d8s_at_node
        self.receivers = grid.add_zeros("flow__receiver_node", at="node", dtype=int)
        self.links = grid.add_zeros("flow__link_to_receiver_node", at="node", dtype=int)
        self.order = grid.add_zeros("flow__upstream_node_order", at="node", dtype=int)
        self.flood = grid.add_zeros("flood_status_code", at="node", dtype=int)
        self.slope = grid.add_zeros("topographic__steepest_slope", at="node")
        self.discharge = grid.add_zeros("surface_water__discharge", at="node")
        self.surface = grid.at_node["topographic__elevation"].reshape(terrain.base.shape)
        self.runoff = grid.at_node["water__unit_flux_in"].reshape(terrain.base.shape)
        self.spacing = terrain.dx

    def run_one_step(self):
        surface = self.surface.ravel()
        filled = self.graph.update_routes(self.surface).ravel()
        routes = self.graph.impl()
        self.receivers[:] = routes.receivers[:, 0]
        distance = routes.receivers_distance[:, 0]
        direction = self.direction[self.receivers - self.nodes + self.direction.size // 2]
        self.links[:] = np.where(direction >= 0, self.links_at_node[self.nodes, direction], -1)
        self.order[:] = routes.nodes_indices_bottomup
        self.flood[:] = np.where(filled > surface, 3, 0)
        self.slope[:] = (surface - surface[self.receivers]) / np.maximum(distance, self.spacing)
        self.discharge[:] = self.graph.accumulate(self.runoff).ravel()


class Sediment:
    def __init__(self, terrain, k, diffusivity, settling, routing, *, weathered_cover=False):
        _reject_unsupported_change_limits(terrain,'SPACE sediment')
        from landlab import NodeStatus, RasterModelGrid
        from landlab.components import PriorityFloodFlowRouter, SpaceLargeScaleEroder, TaylorNonLinearDiffuser

        self.terrain = terrain
        grid = self.grid = RasterModelGrid(terrain.base.shape, xy_spacing=terrain.dx)
        # Ocean nodes discharge out of the solve. Lake nodes can pass flow onward.
        grid.status_at_node[terrain.ocean.ravel()] = NodeStatus.FIXED_VALUE
        self.height = terrain.base.copy()
        self.surface = grid.add_field("topographic__elevation", self.height.ravel().copy()).reshape(self.height.shape)
        self.soil = grid.add_field("soil__depth", np.where(terrain.active, .65, 0).ravel()).reshape(self.height.shape)
        self.rock = grid.add_field("bedrock__elevation", (self.surface - self.soil).ravel()).reshape(self.height.shape)
        self.runoff = grid.add_field("water__unit_flux_in", terrain.rain.ravel().copy()).reshape(self.height.shape)
        if routing == "landlab":
            self.flow = PriorityFloodFlowRouter(grid, flow_metric="D8", depression_handler="fill", epsilon=True)
        else:
            self.flow = SpaceDrainage(grid, terrain)
        erosion = np.where(terrain.active, k * terrain.erodibility, 0).ravel()
        self.space = SpaceLargeScaleEroder(
            grid, K_br=erosion, K_sed=erosion * 4, F_f=.2, phi=.25, H_star=.85, v_s=settling,
            m_sp=.5, n_sp=1., sp_crit_sed=.000015, sp_crit_br=.000025, erode_flooded_nodes=False,
        )
        self.weatherer = None
        if weathered_cover:
            from landlab.components import DepthDependentTaylorDiffuser, ExponentialWeatherer
            grid.status_at_node[terrain.water.ravel()] = NodeStatus.FIXED_VALUE
            humidity = terrain.samples[..., 5].ravel()
            production = (.000075 + .00022*humidity) * np.clip(terrain.erodibility.ravel(), .45, 1.4)
            self.weatherer = ExponentialWeatherer(grid, soil_production_maximum_rate=production,
                                                 soil_production_decay_depth=.78)
            self.hillslopes = DepthDependentTaylorDiffuser(
                grid, soil_transport_velocity=diffusivity / .65, soil_transport_decay_depth=.65,
                slope_crit=.74, nterms=2, dynamic_dt=True, if_unstable="raise",
            )
        else:
            self.hillslopes = TaylorNonLinearDiffuser(
                grid, linear_diffusivity=diffusivity, slope_crit=.85, nterms=2, dynamic_dt=True, if_unstable="raise",
            )
        self.sediment_in_water = 0.
        self.slope_rock_vol = 0.

    def advance(self, dt, runoff):
        t = self.terrain
        self.surface[:] = self.height + dt * t.uplift
        self.surface[t.water] = t.level[t.water]
        self.rock[:] = self.surface - self.soil
        self.runoff[:] = runoff
        self.flow.run_one_step()
        # Priority flood sometimes routes across an adverse bed slope. SPACE
        # masks these nodes after evaluating its erosion law, which otherwise
        # feeds a negative slope into the threshold exponential.
        slope = self.grid.at_node["topographic__steepest_slope"]
        np.maximum(slope, 0, out=slope)
        self.space.run_one_step(dt)
        self.sediment_in_water += float(self.soil[t.water].sum() * t.dx**2)
        self.soil[t.water] = 0
        self.surface[t.water] = t.level[t.water]
        self.rock[t.water] = self.surface[t.water]
        if self.weatherer is not None:
            self.weatherer.calc_soil_prod_rate()
            self.hillslopes.run_one_step(dt)
        else:
            after_fluvial = self.surface.copy()
            self.hillslopes.run_one_step(dt)
            creep_change = self.surface - after_fluvial
            # Transported material becomes a cover on the receiving hillslope.
            self.slope_rock_vol += float(np.maximum(-creep_change[t.active] - self.soil[t.active], 0).sum() * t.dx**2)
            self.soil[t.active] = np.maximum(0, self.soil[t.active] + creep_change[t.active])
        self.height[:] = self.surface
        t.constrain(self.height)


class Nest:
    def __init__(self, parent, fine):
        a, b = parent.terrain, fine.terrain
        self.parent, self.fine = parent, fine
        offset_a, offset_b = (a.base.shape[0] - 1) / 2, (b.base.shape[0] - 1) / 2
        scale = a.dx / b.dx
        lo, hi = offset_a - offset_b / scale, offset_a + offset_b / scale
        if lo < 2 or hi > a.base.shape[0] - 3 or lo % 1 or hi % 1:
            raise ValueError("The two centered grid rims must align on parent sample centers.")
        self.inside = inner = np.zeros_like(a.water)
        inner[int(lo):int(hi) + 1, int(lo):int(hi) + 1] = True
        self.external = ~(inner | a.rim | a.ocean)
        self.parent_probe = np.array(np.nonzero(b.rim)) / scale + lo
        self.fine_original_rim = b.base[b.rim]
        # Border source terms go in the first active cell; rim cells are outlets.
        y, x = np.indices(a.base.shape)
        end = b.base.shape[0] - 2
        fine_y = np.clip(np.rint((y - lo) * scale).astype(np.int32), 1, end)
        fine_x = np.clip(np.rint((x - lo) * scale).astype(np.int32), 1, end)
        self.entry_map = (fine_y * b.base.shape[1] + fine_x).ravel()

    def forcing(self):
        a, b = self.parent.terrain, self.fine.terrain
        rim = map_coordinates(self.parent.height - a.base, self.parent_probe, order=1)
        # Use the parent's solved graph. Stop every parcel at its first entry, so
        # runoff generated in the nest or reentering it can't be counted twice.
        graph = self.parent.graph.impl()
        order = graph.nodes_indices_bottomup[::-1]
        rank = np.empty(order.size, dtype=np.int32)
        rank[order] = np.arange(order.size, dtype=np.int32)
        nodes = np.flatnonzero(self.external)
        counts = graph.receivers_count[nodes]
        donors, slots = np.nonzero(np.arange(graph.receivers.shape[1]) < counts[:, None])
        origins = nodes[donors]
        destinations = graph.receivers[origins, slots]
        weights = graph.receivers_weight[origins, slots]
        internal = self.external.ravel()[destinations] & (origins != destinations)
        operator = csr_matrix(
            (-weights[internal], (rank[destinations[internal]], rank[origins[internal]])),
            shape=(order.size, order.size),
        )
        src = np.where(self.external, a.rain * a.dx**2, 0).ravel()
        flux = spsolve_triangular(operator, src[order], lower=True, unit_diagonal=True)
        entering = self.inside.ravel()[destinations] & (weights > 0)
        incoming = weights[entering] * flux[rank[origins[entering]]]
        entries = self.entry_map[destinations[entering]]
        inject = np.bincount(entries, weights=incoming, minlength=b.base.size).reshape(b.base.shape)
        return rim, inject / b.dx**2

    def set_rim(self, delta):
        b = self.fine.terrain
        self.fine.height[b.rim] = self.fine_original_rim + delta
        b.constrain(self.fine.height)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("parent", type=Path)
    p.add_argument("fine", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--model", choices=["fastscape", "irregular", "space"], default="fastscape")
    p.add_argument("--years", type=int, default=1_600_000)
    p.add_argument("--dt", type=int, default=8_000)
    p.add_argument("--parent-ratio", type=int, default=4)
    p.add_argument("--k", type=float, default=9e-7)
    p.add_argument("--diffusivity", type=float, default=.010)
    p.add_argument("--slope-exponent", type=float, default=4.)
    p.add_argument("--settling", type=float, default=.7)
    p.add_argument("--space-routing", choices=["fastscape", "landlab"], default="fastscape")
    p.add_argument("--inherited-texture", type=float, default=0., help="Maximum metres of pre-existing terrain texture.")
    p.add_argument("--paleouplift", type=float, default=0., help="Optional historical massif uplift control, metres/year.")
    p.add_argument("--massif-growth", type=float, default=0., help="Fraction of broad relief grown during the run.")
    p.add_argument("--geology", type=float, default=0., help="Strength of the mapped bedrock contrast.")
    p.add_argument("--unlayered-rock", action="store_true", help="Use lateral erodibility variation without strata.")
    p.add_argument("--regional-transport", action="store_true", help="Map incision, hillslope creep and critical slope from local relief and rock.")
    p.add_argument("--initial-relief", type=float, default=0., help="Metres of starting outcrop relief.")
    p.add_argument("--uplift-contrast", type=float, default=0., help="Amplitude of regional uplift variation, metres/year.")
    p.add_argument("--uplift-by-relief", action="store_true", help="Concentrate added uplift on slopes above local base level.")
    p.add_argument("--storms", action="store_true", help="Vary rainfall in fixed 64 kyr epochs.")
    p.add_argument("--rock-failure", type=float, default=0., help="Extra transport above the local critical slope, m²/year.")
    p.add_argument("--incision-threshold", type=float, default=0., help="Minimum sqrt(discharge) times grade for incision.")
    p.add_argument("--channel-source-km2", type=float, default=0.,
                   help="Discharge required before incision, as km² of catchment receiving 1 m/yr of runoff.")
    p.add_argument("--forcing-seed", type=int, default=5501)
    p.add_argument("--fine-routing", choices=["multiple", "steepest"], default="multiple")
    p.add_argument("--incision-width", type=float, default=0.,
                   help="Reference width in metres for unit-width incision. Zero keeps per-node discharge.")
    p.add_argument("--incision-support", type=float, default=0.,
                   help="Gaussian support in metres for routing elevation, unit discharge and incision.")
    p.add_argument("--hydraulic-spacing", type=int, default=0,
                   help="Route runoff on a fixed metric grid coupled to the independently evolved mesh.")
    p.add_argument("--match-hydraulic-cut", action="store_true",
                   help="Correct interpolation of incision at shared hydraulic vertices.")
    args = p.parse_args()
    if args.years <= 0 or args.dt <= 0 or args.parent_ratio <= 0 or args.years % args.dt:
        p.error("Use positive timesteps, parent ratio and a duration divisible by the fine timestep.")
    if not 0 <= args.massif_growth <= 1:
        p.error("Massif growth must be between 0 and 1.")
    if any(not np.isfinite(value) or value < 0 for value in (
        args.geology, args.initial_relief, args.uplift_contrast, args.rock_failure, args.incision_threshold,
        args.channel_source_km2, args.incision_width, args.incision_support, args.hydraulic_spacing,
    )) or not 0 <= args.forcing_seed <= 2**32 - 1000:
        p.error("Use finite nonnegative forcing settings and an unsigned forcing seed.")
    if args.model != "irregular" and (args.rock_failure or args.incision_threshold):
        p.error("Rock failure and threshold incision use the irregular mesh.")
    if args.regional_transport and args.model != "irregular":
        p.error("Regional hillslope transport uses the irregular mesh.")
    if args.model != "irregular" and (args.fine_routing != "multiple" or args.incision_width or args.hydraulic_spacing):
        p.error("Fine routing and unit-width incision controls use the irregular mesh.")
    if args.incision_width and args.channel_source_km2:
        p.error("Use the raw discharge cutoff and unit-width law in separate controls.")
    if args.incision_support and (not args.incision_width or args.incision_threshold):
        p.error("Metric incision support uses unit-width incision without the optional stream-power threshold.")
    if args.hydraulic_spacing and (args.channel_source_km2 or args.incision_threshold or args.fine_routing != "multiple"):
        p.error("The hydraulic grid requires multiple flow without the legacy cutoff settings.")
    if args.match_hydraulic_cut and not args.hydraulic_spacing:
        p.error("Matching the applied cut requires a hydraulic grid.")
    if args.model == "space" and ((args.geology and not args.unlayered_rock) or args.channel_source_km2):
        p.error("Time-varying strata and the channel discharge threshold use the Fastscape models.")
    coarse_dt = args.dt * args.parent_ratio
    if args.storms and STORM_YEARS % coarse_dt:
        p.error("The parent timestep must divide the storm epoch.")
    start = time.monotonic()
    physics = Forcing(geology=args.geology, initial_relief=args.initial_relief, uplift_contrast=args.uplift_contrast,
                      seed=args.forcing_seed, uplift_by_relief=args.uplift_by_relief, layered_rock=not args.unlayered_rock,
                      regional_transport=args.regional_transport)
    a, b = (Terrain(path, args.inherited_texture, args.paleouplift, args.massif_growth, args.years, physics)
            for path in (args.parent, args.fine))
    if args.hydraulic_spacing and (args.hydraulic_spacing % b.dx or
                                   (b.base.shape[0] - 1) * b.dx % (2 * args.hydraulic_spacing)):
        p.error("Hydraulic spacing must align with the sampled centre and rim.")
    history = None
    if args.storms:
        history = [StormHistory(terrain, args.years, args.forcing_seed) for terrain in (a, b)]
        for climate, terrain in zip(history, (a, b)):
            climate.seek(0, terrain.rain)
    channel_discharge = args.channel_source_km2 * 1e6
    parent = Fastscape(a, args.k, args.diffusivity, args.slope_exponent, channel_discharge)
    if args.model == "space":
        fine = Sediment(b, args.k, args.diffusivity, args.settling, args.space_routing)
    elif args.model == "irregular":
        fine = IrregularFastscape(b, args.k, args.diffusivity, args.slope_exponent, args.rock_failure,
                                  args.incision_threshold, channel_discharge,
                                  routing=args.fine_routing, incision_width=args.incision_width,
                                  incision_support=args.incision_support, hydraulic_spacing=args.hydraulic_spacing,
                                  match_hydraulic_cut=args.match_hydraulic_cut)
    else:
        fine = Fastscape(b, args.k, args.diffusivity, args.slope_exponent, channel_discharge)
    # Record the actual age-zero surface, including mesh sampling, for the
    # erosion audit. Keep the original input height for nonmesh controls.
    initial = fine.raster_surface() if args.model == "irregular" else b.base
    nest = Nest(parent, fine)
    parent.route()
    rim, inflow = nest.forcing()
    discharge = []
    next_report = 0
    for age in range(0, args.years, coarse_dt):
        if history and history[0].seek(age, a.rain):
            history[1].seek(age, b.rain)
            if args.model == "irregular":
                fine.update_rain()
            rim, inflow = nest.forcing()
        block = min(coarse_dt, args.years - age)
        parent.advance(block, a.rain)
        parent.route()
        next_rim, next_inflow = nest.forcing()
        for offset in range(0, block, args.dt):
            fraction = (offset + args.dt) / block
            nest.set_rim(rim + (next_rim - rim) * fraction)
            added = inflow + (next_inflow - inflow) * fraction
            fine.advance(args.dt, b.rain + added)
            discharge.append(float(added.sum() * b.dx**2))
        rim, inflow = next_rim, next_inflow
        if age + block >= next_report:
            elapsed = time.monotonic() - start
            print(f"{args.model}: {age + block:>9,d} yr, {elapsed:.1f} s", flush=True)
            next_report = ((age + block) // 100_000 + 1) * 100_000
    surface = fine.raster_surface() if args.model == "irregular" else fine.height
    fine_soil = getattr(fine, "soil", np.empty(0))
    if not all(np.isfinite(field).all() for field in (surface, parent.height, fine_soil)):
        raise RuntimeError("Non-finite reference height.")
    seconds = time.monotonic() - start
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    np.savez(args.output, height=surface.astype("f4"), outer=parent.height.astype("f4"),
             soil=fine_soil.astype("f4"), initial=initial.astype("f4"))
    result = {
        "model": args.model, "years": args.years, "dt": args.dt, "parentDt": coarse_dt, "k": args.k,
        "slopeExponent": args.slope_exponent, "diffusivity": args.diffusivity, "settling": args.settling,
        "inheritedTextureMaxM": args.inherited_texture, "paleoupliftMPerYr": args.paleouplift,
        "massifGrowthFraction": args.massif_growth,
        "geology": args.geology, "initialReliefM": args.initial_relief, "upliftContrastMPerYr": args.uplift_contrast,
        "layeredRock": bool(args.geology and not args.unlayered_rock), "channelSourceKm2": args.channel_source_km2,
        "regionalTransport": args.regional_transport,
        "fineRouting": args.fine_routing, "incisionWidthM": args.incision_width,
        "incisionSupportM": args.incision_support,
        "hydraulicSpacingM": args.hydraulic_spacing,
        "matchHydraulicCut": args.match_hydraulic_cut,
        "upliftByRelief": args.uplift_by_relief,
        "stormEpochYears": STORM_YEARS if args.storms else None,
        "rockFailureM2PerYr": args.rock_failure, "incisionThreshold": args.incision_threshold, "forcingSeed": args.forcing_seed,
        "spaceRouting": args.space_routing if args.model == "space" else None,
        "seconds": seconds, "peakRSSMiB": rss / 2**20,
        "parentSpacing": a.dx, "fineSpacing": b.dx, "parentSize": a.base.shape[0], "fineSize": b.base.shape[0],
        "externalRunoffMedianM3PerYr": float(np.median(discharge)),
        "externalRunoffMaxM3PerYr": max(discharge),
        "parentAuthoredWet": int(a.water.sum()), "fineAuthoredWet": int(b.water.sum()),
        "parentLakeCells": int(a.lake.sum()), "fineLakeCells": int(b.lake.sum()),
        "parentLakeFootprintChanges": a.lake_footprint_changes(parent.height),
        "fineLakeFootprintChanges": b.lake_footprint_changes(surface),
        "parentWetHeightMaxDelta": float(np.max(np.abs(parent.height[a.water] - a.base[a.water]), initial=0)),
        "fineWetHeightMaxDelta": float(np.max(np.abs(surface[b.water] - b.base[b.water]), initial=0)),
        "maxParentUpliftM": float(a.uplift.max() * args.years),
        "maxFineUpliftM": float(b.uplift.max() * args.years),
        "parentSPLCorrections": parent.corrections,
        "fineSPLCorrections": getattr(fine, "corrections", None),
        "waterSedimentRemovedM3": getattr(fine, "sediment_in_water", None),
        "creepBedrockRemovalM3": getattr(fine, "slope_rock_vol", None),
    }
    args.output.with_suffix(".json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
