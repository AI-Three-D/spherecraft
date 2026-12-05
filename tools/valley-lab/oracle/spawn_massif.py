"""Regional uplift and incision controls for the warm spawn massif."""
import argparse
import hashlib
import json
from pathlib import Path
import time

import fastscapelib as fs
import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, map_coordinates, maximum_filter, minimum_filter
from scipy.spatial import cKDTree

from forcing import coordinates, field
from lateral_bedrock import LateralBedrock
from network_floor import smootherstep
from run import IrregularFastscape, Sediment, Terrain


class DebrisFlowFastscape(IrregularFastscape):
    """Add episodic bed scour in steep, colluvium-fed hollows."""

    def apply_channel_discharge(self, q):
        graph = self.graph.impl()
        nodes = np.flatnonzero((q > 14_000.) & (q < 255_000.) & ~self.fixed)
        receiver = graph.receivers[nodes, 0]
        distance = graph.receivers_distance[nodes, 0]
        grade = (self.surface[nodes] - self.surface[receiver]) / np.maximum(distance, 1.)
        # Saturate once there is enough contributing area to entrain debris.
        # Large catchments and gentle reaches return to fluvial incision.
        supply = smootherstep((q[nodes] - 14_000.) / 26_000.)
        retention = 1. - smootherstep((q[nodes] - 65_000.) / 190_000.)
        steepness = smootherstep((grade - .22) / .35)
        # In the existing n=1 implicit solve the rates add in sqrt(Q).
        scour = np.sqrt(65_000.) * supply * retention * steepness
        super().apply_channel_discharge(q)
        q[nodes] = (np.sqrt(q[nodes]) + scour)**2


def regional_evolution(terrain, kind, years, step, handoff=None, rebound=1., checkpoint=None, *,
                       mesh_sampling="jittered", layered_thrust=True, variable_headwaters=False,
                       lateral_rate=0., migrating_uplift=False, debris_flows=False, buried_relief=0.):
    h = terrain.base.astype(float).copy()
    dx = terrain.dx
    x, y = coordinates(h.shape, dx)
    fixed = terrain.rim | terrain.water
    shore = distance_transform_edt(~terrain.water, sampling=dx)
    # Estimate relative uplift above today's piedmont and mute vertical
    # forcing beside existing lake outlets and the ocean.
    lows = minimum_filter(h, size=2 * round(2250 / dx) + 1)
    relief = gaussian_filter(h - lows, 480 / dx)
    rock = terrain.erodibility
    zone = field(x, y, 4900, 71007)
    fault = field((x + .46 * y) * 2.3, y - .46 * x, 1620, 71031)
    upland = smootherstep((relief - 105.) / 815.)
    uplift = np.minimum(terrain.uplift, .00012) + .000115 * upland * (.73 + .48 * zone)
    uplift *= smootherstep((shore - 110) / 450)
    uplift[fixed] = 0.
    erosion = 1.45e-6 * rock * np.clip(1. + .48 * zone, .61, 1.4)
    boundary = terrain.rim | terrain.ocean
    floor = terrain.floor.copy()
    imposed = np.zeros_like(fixed)
    if kind == "trunks":
        # Use the top graph's downstream base-level trend with local terrain
        # deciding where each kilometre-scale segment occupies the valley.
        axis = np.linspace(-1, 1, len(h)) * ((len(h) - 1) * dx / 2)
        yy, xx = np.meshgrid(axis, axis, indexing="ij")
        points = np.column_stack((xx.ravel(), yy.ravel()))
        lines = []
        for edge in handoff["segments"]:
            if edge["kind"] != 2:
                continue
            a, b = np.asarray(edge["a"]), np.asarray(edge["b"])
            distance = np.linalg.norm(b - a)
            for f in np.linspace(0, 1, max(2, round(distance / 120))):
                lines.append([*(a + (b - a) * f), edge["height"] * (1-f) + edge["endHeight"] * f])
        locations = np.asarray(lines)
        dist, near = cKDTree(locations[:, :2]).query(points)
        dist, near = dist.reshape(h.shape), near.reshape(h.shape)
        target = np.minimum(h, np.maximum(locations[near, 2], h - 85.))
        influence = smootherstep((210 - dist) / 160) * smootherstep((shore - 95) / 260.)
        h += influence * (target - h)
        # Only points on the mapped base level stay fixed during incision.
        imposed = (influence > .96) & ~fixed
        fixed |= imposed
        erosion[imposed] = 0.
        uplift[imposed] = 0.
    growing = kind.startswith("growth")
    fractured = kind in ("growth-faulted", "growth-weathered", "growth-space", "growth-soil", "growth-thrust")
    if growing:
        # Start with a low-relief fold belt. Buried rock provinces control
        # renewed uplift and weathering while the drainage divides migrate.
        base = gaussian_filter(minimum_filter(h, size=2 * round(3400 / dx) + 1), 570 / dx)
        ridge = gaussian_filter(np.maximum(h - base, 0.), 820 / dx)
        protected = smootherstep((shore - 80) / 420) * ~fixed
        removal, bound = (.92, .96) if fractured else (.76, .91)
        displaced = protected * np.minimum(removal * ridge, bound * np.maximum(h - base, 0.))
        h -= displaced
        burial_m = 0.
        if buried_relief:
            # Let the same tectonic forcing build on lower country. Preserve
            # short inherited relief while removing the residual mountain dome.
            remaining = np.maximum(h-base, 0.)
            buried = np.minimum(remaining, gaussian_filter(remaining, 640/dx))
            buried *= buried_relief * protected * smootherstep((ridge - 150.) / 520.)
            h -= buried
            burial_m = float(buried.max())
        transverse = field(.69*x + .72*y, 2.8*(-.72*x + .69*y), 2700, 41911)
        subsidiary = field(x, y, 1300, 33293)
        fold = np.maximum(.39, .88 + .66 * transverse + .32 * subsidiary)
        uplift_relief = ridge
        if kind == "growth-foldbelt" or fractured:
            # Spread the uplift over fault blocks beside the original crest.
            # The wider shoulders form over time and drain as they grow.
            spread = gaussian_filter(maximum_filter(ridge, size=2*round(1620/dx)+1), 760/dx)
            uplift_relief = .37 * ridge + .58 * spread
            fold *= .87 + .30 * field(.90*x+.43*y, (-.43*x+.90*y)*2.15, 3900, 9353)
        tectonic = (rebound * uplift_relief + 140 * smootherstep((uplift_relief - 25) / 140)) / years
        uplift = protected * tectonic * (.50 + .50 * fold)
        uplift += np.where(fixed, 0., .11 * terrain.uplift)
        erosion = 2.2e-6 * rock * (1.45 - .53 * fold + .62 * np.exp(-((fault-.08)/.23)**2))
        if fractured:
            bend = field(x, y, 5100, 71807)
            joint = field((.80*x + .60*y)*1.5 + 680*bend, (-.60*x + .80*y)*.41, 1560, 71839)
            damage = np.exp(-((joint + .14)/.105)**2)
            if kind != "growth-faulted":
                # Discontinuous zones can steer a branch without imprinting
                # a long parallel trough across the entire uplifted block.
                continuity = smootherstep((field(x, y, 2900, 71593) + .38) / .57)
                crossing = field((.38*x-.92*y)*1.9, .92*x+.38*y, 2400, 71519)
                damage = damage * continuity + .65 * np.exp(-((crossing - .10)/.12)**2) * (1 - continuity)
            # Uplifting blocks on either side of the weak rock lets a few
            # early drainages grow into major valleys and capture neighbours.
            uplift *= 1. - .46 * damage
            erosion *= 1. + 4.6 * damage
        if kind == "growth-thrust":
            # Build a chain of tilted blocks instead of lifting the centre
            # of one pre-existing dome. Broad strain follows the authored
            # ridge. Faulted rock between blocks can become new trunk valleys.
            warped = deform_fault_blocks(terrain, base + ridge, 2160.)[0] - base
            warped = gaussian_filter(np.maximum(warped, 0.), 390 / dx)
            block_weight = smootherstep((transverse + .26) / .58)
            blocks = .31 * ridge + (.42 + .52 * block_weight) * warped
            uplift *= np.divide(blocks + 120., uplift_relief + 120.)
            uplift *= 1. - .28 * damage
            if layered_thrust:
                lithology = terrain.samples[..., 11]
                terrain.strata_offset = (.08*x - .055*y + 240*zone + 90*damage).astype("f4")
                terrain.strata_strength = (.17 + .46*lithology).astype("f4")
    if kind in ("growth-space", "growth-soil"):
        return evolve_space(terrain, h, erosion, uplift, years, step, rebound, checkpoint,
                            weathered_cover=kind == "growth-soil")
    if kind != "growth" and growing:
        height, summary = evolve_irregular(terrain, h, erosion, uplift, years, step, rebound, kind, checkpoint,
                                           mesh_sampling=mesh_sampling, variable_headwaters=variable_headwaters,
                                           lateral_rate=lateral_rate, migrating_uplift=migrating_uplift,
                                           debris_flows=debris_flows)
        summary.update(buriedReliefFraction=buried_relief, maximumBuriedReliefM=burial_m)
        return height, summary
    grid = fs.RasterGrid(h.shape, [dx, dx], fs.NodeStatus.FIXED_VALUE)
    router = fs.SingleFlowRouter() if kind == "growth" else fs.MultiFlowRouter(7.)
    graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), router])
    graph.base_levels = np.flatnonzero(boundary)
    erosion[fixed] = 0.
    cutter = fs.SPLEroder(graph, erosion, .5, 1.)
    creep = fs.DiffusionADIEroder(grid, .009 if kind == "growth" else .045)
    runoff = terrain.rain * 1.18
    cutoff = (130_000 + 180_000 * (1 - upland)) * (1.05 - .31 * zone)
    if kind == "growth":
        cutoff = 26_000 + 49_000 * (1 - upland)
    static = h.copy()
    ridge = .6 + .4 * smootherstep((relief - 330.) / 300.)
    for i, start in enumerate(range(0, years, step)):
        span = min(step, years - start)
        pulse = 1 + .36 * np.sin(3 * np.pi * start / years) if growing else 1.
        h += span * uplift * pulse
        hydraulic = np.where(terrain.water, terrain.level, h)
        if kind == "structure" and i % 8 == 0:
            sy, sx = np.gradient(gaussian_filter(hydraulic, 145 / dx), dx)
            heading = np.arctan2(sy, sx)
            direction = .41 + .76 * zone
            alignment = np.cos(heading - direction)**4 + .28 * np.sin(heading - direction)**4
            fault_zone = np.exp(-((fault - .08) / .24)**2)
            cutter.k_coef = erosion * (.56 + 1.4 * alignment + 1.22 * fault_zone * ridge)
        graph.update_routes(hydraulic)
        discharge = np.maximum(graph.accumulate(runoff) - cutoff, 0.)
        h -= cutter.erode(hydraulic, discharge, span)
        # Limit the base-level floor on land while protecting the existing
        # water footprints and the transmitted regional trunk.
        h -= creep.erode(np.where(terrain.water, terrain.level, h), span)
        h[~fixed] = np.maximum(h[~fixed], floor[~fixed] + .01)
        h[fixed] = static[fixed]
        if i % 250 == 0:
            print(f"{kind}: {start / 1e6:.2f} Myr", flush=True)
    return h, {"imposedCells": int(imposed.sum()), "maxUpliftM": float(years * uplift.max()),
               "wetGroundDifferenceM": float(abs(h[terrain.water] - terrain.base[terrain.water]).max(initial=0)),
               "maximumM": float(h.max())}


def load_checkpoint(checkpoint, fields):
    if checkpoint is None or not checkpoint[0].exists():
        return 0, {}
    path, identity = checkpoint
    with np.load(path, allow_pickle=False) as data:
        if str(data["identity"]) != identity:
            raise ValueError("The checkpoint was written for different terrain, parameters or code.")
        age = int(data["age"])
        for key, value in fields.items():
            value[:] = data[key]
        extra = {name: float(data[name]) for name in data.files if name.startswith("total_")}
    return age, extra


def save_checkpoint(checkpoint, age, step, fields):
    if checkpoint is None or (age // 250_000 == (age-step) // 250_000):
        return
    path, identity = checkpoint
    temporary = path.with_suffix(".writing.npz")
    np.savez(temporary, identity=identity, age=age, **fields)
    temporary.replace(path)


def evolve_irregular(terrain, initial, erosion, uplift, years, step, rebound, kind, checkpoint, *,
                     mesh_sampling, variable_headwaters, lateral_rate, migrating_uplift, debris_flows):
    original = terrain.base
    terrain.base = initial
    terrain.uplift = uplift
    coupled = kind != "growth-irregular"
    rock_failure = .055 if coupled else 0.
    if coupled:
        hardness = gaussian_filter(np.clip(1.35 - terrain.erodibility, 0., 1.), 105/terrain.dx)
        terrain.critical_slope = .42 + .47 * hardness
        if kind == "growth-weathered":
            # Moist saprolite transmits colluvium below the angle supported
            # by rock. Creeks can cut through to the strong substrate.
            humidity = terrain.samples[..., 5]
            strength = np.clip(hardness + .21 - .52 * humidity, 0., 1.)
            terrain.critical_slope = .28 + .46 * strength
            terrain.creep_scale = 1.25 - .65 * strength
            rock_failure = .14
        if kind == "growth-thrust":
            terrain.critical_slope = .38 + .35 * hardness
            terrain.creep_scale = 1.15 - .48 * hardness
            rock_failure = .075
    terrain.erodibility = erosion / 2.2e-6
    # The routing triangle orientations and Voronoi areas belong to the
    # regional process grid. Do not transfer this solve to every display tile.
    routing = "multiple" if kind in ("growth-divided", "growth-weathered") else "steepest"
    channel_threshold = 32_000.
    if variable_headwaters:
        # A continuous rock map controls the area needed to sustain a headwater.
        # The threshold remains in discharge units across both mesh samplers.
        rock = gaussian_filter(terrain.erodibility, 105 / terrain.dx)
        channel_threshold *= np.clip((1.46 / np.maximum(rock, .18))**2.7, .22, 6.)
    model = DebrisFlowFastscape if debris_flows else IrregularFastscape
    process = model(terrain, 2.2e-6, .008, 7., routing=routing, channel_discharge=channel_threshold,
                    rock_failure=rock_failure, mesh_sampling=mesh_sampling)
    lateral = LateralBedrock(process, lateral_rate) if lateral_rate else None
    regional_uplift = process.uplift.copy()
    if migrating_uplift:
        x, y = coordinates(initial.shape, terrain.dx)
        rock = gaussian_filter(terrain.samples[..., 10].astype(float), 540. / terrain.dx)
        phase = np.pi * np.tanh((.66*x + .75*y + 2900.*(rock-.35)) / 5300.)
        phase = map_coordinates(phase, process.sample_positions, order=1)
        cos_phase, sin_phase = np.cos(phase), np.sin(phase)
    state = {"surface": process.surface}
    if process.rock_uplift is not None:
        state["rock_uplift"] = process.rock_uplift
    age, totals = load_checkpoint(checkpoint, state)
    export = totals.get("total_lateral_export", 0.)
    process.age = age
    for i, start in enumerate(range(age, years, step)):
        dt = min(step, years - start)
        progress = (start + dt*.5) / years
        pulse = 1 + .36 * np.sin(3 * np.pi * progress)
        if migrating_uplift:
            cycle = 2 * np.pi * progress
            # Changing the order of uplift lets divides move. Keep the
            # accumulated uplift equal to the original growth history.
            pulse = (1 + .72 / (3*np.pi)) * (1 + .67 * (
                np.sin(cycle) * cos_phase + np.cos(cycle) * sin_phase))
        process.uplift[:] = pulse * regional_uplift
        process.advance(dt, terrain.rain)
        if lateral is not None:
            export += lateral.advance(dt)
        save_checkpoint(checkpoint, start + dt, dt, {**state, "total_lateral_export": export})
        if i % 250 == 0:
            print(f"irregular{' with wall failure' if coupled else ''}: {start / 1e6:.2f} Myr", flush=True)
    height = process.raster_surface()
    terrain.base = original
    return height, {"maxUpliftM": float(years * uplift.max()), "rebound": rebound,
                    "lateralFailure": coupled,
                    "routing": routing, "meshSampling": mesh_sampling,
                    "headwaterThresholdRangeM3PerYear": [float(np.min(channel_threshold)),
                                                          float(np.max(channel_threshold))],
                    "meshNodes": int(process.surface.size), "hillslopeStableStepYears": process.stable_dt,
                    "lateralErodibility": lateral_rate, "lateralExportM3": export,
                    "migratingUplift": migrating_uplift,
                    "debrisFlows": debris_flows,
                    "strataMotion": "integrated-uplift" if process.rock_uplift is not None else None,
                    "maximumAccumulatedRockUpliftM": float(process.rock_uplift.max()) if process.rock_uplift is not None else None,
                    "wetGroundDifferenceM": float(abs(height[terrain.water] - original[terrain.water]).max(initial=0)),
                    "maximumM": float(height.max())}


def evolve_space(terrain, initial, erosion, uplift, years, step, rebound, checkpoint, *, weathered_cover=False):
    """Run the uplift history with a mobile sediment cover and downstream sediment flux."""
    original = terrain.base
    terrain.base = initial
    terrain.erodibility = erosion / 2.2e-6
    model = Sediment(terrain, 1.16e-6, .008, 1.25, "fastscape", weathered_cover=weathered_cover)
    state = {"height": model.height, "soil": model.soil}
    age, totals = load_checkpoint(checkpoint, state)
    model.sediment_in_water = totals.get("total_water_sediment", 0.)
    model.slope_rock_vol = totals.get("total_hillslope_rock", 0.)
    for i, start in enumerate(range(age, years, step)):
        dt = min(step, years - start)
        pulse = 1 + .36 * np.sin(3 * np.pi * (start + dt*.5) / years)
        terrain.uplift = uplift * pulse
        model.advance(dt, terrain.rain)
        save_checkpoint(checkpoint, start + dt, dt, {**state, "total_water_sediment": model.sediment_in_water,
                                                   "total_hillslope_rock": model.slope_rock_vol})
        if i % 250 == 0:
            print(f"SPACE: {start / 1e6:.2f} Myr", flush=True)
    terrain.base = original
    terrain.constrain(model.height)
    sediment = model.soil[terrain.active]
    return model.height, {"rebound": rebound, "maxUpliftM": float(years * uplift.max()), "weatheredCover": weathered_cover,
                          "sedimentInWaterM3": model.sediment_in_water,
                          "landSedimentM3": float(sediment.sum() * terrain.dx**2),
                          "soilDepthP90M": float(np.quantile(sediment, .9)),
                          "wetGroundDifferenceM": float(abs(model.height[terrain.water] - original[terrain.water]).max(initial=0))}


def spread_piedmont(terrain, bed, reach):
    """Spread the old uplifted relief across a broader piedmont after incision."""
    dx = terrain.dx
    z = terrain.base
    radius = round(3700 / dx)
    low = gaussian_filter(minimum_filter(z, size=2*radius+1), 660 / dx)
    rock = np.maximum(bed-low, 0.)
    # The short component retains the branching outlets of the evolved
    # bedrock. The long component moves foothill relief farther downslope.
    broad = gaussian_filter(rock, reach / dx)
    middle = gaussian_filter(rock, .46 * reach / dx)
    weathered = .55 * broad + .36 * middle + .09 * rock
    wet_distance = distance_transform_edt(~terrain.water, sampling=dx)
    influence = smootherstep((weathered - 12.) / 95.) * smootherstep((wet_distance - 36) / 675.)
    parent = bed + influence * (low+weathered-bed)
    parent[terrain.water] = z[terrain.water]
    terrain.constrain(parent)
    return parent


def talus_redistribution(terrain, bed, years, step, *, flush=False, angle=None):
    """Transfer unstable weathered ground downslope and build the apron from it."""
    height = bed.astype(float).copy()
    dx = terrain.dx
    mobile = terrain.active & (distance_transform_edt(~terrain.water, sampling=dx) > 90.)
    strength = gaussian_filter(np.clip(1.4 - terrain.erodibility, 0., 1.), 84/dx)
    critical = .34 + .29 * strength
    background, activation = .002, .46
    if angle is not None:
        critical = np.tan(np.radians(angle)) + .17*(strength - .32)
        background, activation = 0., .24
    maximum = .32
    dt = min(step, .82 * dx**2 / (6 * maximum))
    interior = (slice(1, None), slice(1, None))
    neighbours = (
        ((slice(1, None), slice(None)), (slice(None, -1), slice(None)), 1.),
        ((slice(None), slice(1, None)), (slice(None), slice(None, -1)), 1.),
        (interior, (slice(None, -1), slice(None, -1)), .5),
        ((slice(1, None), slice(None, -1)), (slice(None, -1), slice(1, None)), .5),
    )
    domains = [(a, b, w * (mobile[a] & mobile[b])) for a, b, w in neighbours]
    count = int(np.ceil(years / dt))
    dt = years / count
    exported = 0.
    transport = None
    if flush:
        grid = fs.RasterGrid(bed.shape, [dx, dx], fs.NodeStatus.FIXED_VALUE)
        transport = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.MultiFlowRouter(7.)])
        transport.base_levels = np.flatnonzero(terrain.rim | terrain.water)
    for i in range(count):
        gy, gx = np.gradient(gaussian_filter(height, .62), dx)
        slope = np.hypot(gy, gx)
        rate = background + (maximum - background) * smootherstep((slope - critical) / activation)
        change = np.zeros_like(height)
        for a, b, support in domains:
            flux = ((dt/dx**2) * .5 * (rate[a]+rate[b])) * support * (height[a]-height[b])
            change[a] -= flux
            change[b] += flux
        if transport is not None:
            if i % 8 == 0:
                transport.update_routes(np.where(terrain.water, terrain.level, height))
                power = np.sqrt(transport.accumulate(terrain.rain)) * slope
                capacity = smootherstep((power - 20.) / 130.)
            sediment = np.maximum(change, 0.) * capacity
            exported += sediment.sum() * dx**2
            change -= sediment
        height += change
        if i % 350 == 0:
            print(f"talus: {i * dt / 1e6:.2f} Myr", flush=True)
    deposit = height - bed
    return height, {"talusStepYears": dt, "massResidualM3": float(deposit.sum() * dx**2 + exported),
                    "sedimentToChannelsM3": float(exported),
                    "talusMovedM3": float(np.maximum(deposit, 0.).sum() * dx**2)}


def denude_crests(terrain, bed, exposure, support):
    """Compare loss of relief from long exposure above a regional valley floor."""
    dx = terrain.dx
    base = gaussian_filter(minimum_filter(bed, size=2*round(2200/dx)+1), 620/dx)
    layer = gaussian_filter(bed, support/dx) if support else bed
    relief = np.maximum(layer - base - 75., 0.)
    weathering = gaussian_filter(terrain.erodibility, 155/dx)
    wet_clearance = distance_transform_edt(~terrain.water, sampling=dx)
    # Integrate exposure-weighted denudation analytically. Low valley
    # floor and local shoreline elevations do not receive this forcing.
    rate = exposure * (.42 + .58*weathering) / 1100.
    retained = relief / (1. + rate*relief)
    offset = (retained - relief) * smootherstep((wet_clearance - 90)/470) * terrain.active
    height = bed + offset
    return height, {"exposure": exposure, "exposureSupportM": support, "exportedM3": float(-offset.sum() * dx**2),
                    "maximumLoweringM": float(-offset.min(initial=0.))}


def deform_fault_blocks(terrain, bed, slip, *, highland_only=False):
    """Advect bedrock along strike across several unequal shear zones."""
    dx = terrain.dx
    x, y = coordinates(bed.shape, dx)
    strike_x, strike_y = .82, .5723635
    across = strike_x*y - strike_y*x
    # Tangential velocity depends only on the cross-fault coordinate.
    # Away from the pinned water it leaves the horizontal area unchanged.
    band = np.tanh((across + 2700.) / 530.) - .94*np.tanh((across + 570.) / 650.)
    band += .76*np.tanh((across - 1540.) / 440.) - .82*np.tanh((across - 4360.) / 600.)
    shore = distance_transform_edt(~terrain.water, sampling=dx)
    shift = .5 * slip * band * smootherstep((shore - 85.) / 520.)
    if highland_only:
        floor = gaussian_filter(minimum_filter(bed, size=2*round(1900./dx)+1), 430./dx)
        exposed_rock = gaussian_filter(np.maximum(bed - floor, 0.), 240./dx)
        shift *= smootherstep((exposed_rock - 64.) / 230.)
    axis = (len(bed) - 1) / 2
    sample = [axis + (y - shift*strike_y) / dx, axis + (x - shift*strike_x) / dx]
    deformed = map_coordinates(bed, sample, order=3, mode="nearest")
    deformed[~terrain.active] = bed[~terrain.active]
    terrain.constrain(deformed)
    return deformed, {"strikeSlipM": slip, "highlandSlip": highland_only,
                      "maximumTranslationM": float(abs(shift).max())}


def refine_massif(terrain, ground, trunk, years, step, *, rock_faces=False):
    """Incise tributary valleys in the evolved parent relief at 16 m."""
    n, dx = len(ground), terrain.dx
    fixed = (terrain.rim | terrain.water).copy()
    flow = np.zeros((n,n), dtype=bool)
    flow.ravel()[trunk] = True
    valley = distance_transform_edt(~flow, sampling=dx)
    lake = distance_transform_edt(~terrain.water, sampling=dx)
    fixed |= (valley < 96) | (lake < 80)
    base = gaussian_filter(minimum_filter(ground, size=2*round(900/dx)+1), 220/dx)
    relief = gaussian_filter(ground-base, 110/dx)
    relief_weight = smootherstep((relief - 35) / 240)
    x, y = coordinates(ground.shape, dx)
    strata = field(x*.63-y*.78, (.78*x+.63*y)*3.3, 690, 88261)
    contrast = field(x, y, 1060, 55303)
    band = .72 + .34 * np.exp(-((strata-.15)/.18)**2) + .40 * contrast
    k = np.where(fixed, 0., 1.06e-6 * terrain.erodibility * band * (.36+.64*relief_weight))
    if rock_faces:
        # Weathered lowland soil stays quiet. A smaller set of exposed
        # headwaters can renew rock walls as the regional surface settles.
        exposure = smootherstep((relief - 70.) / 180.)
        k *= .34 + 2.12 * exposure
    u = np.where(fixed, 0., .000045 * relief_weight * (.72 + .42*contrast))
    grid = fs.RasterGrid(ground.shape, [dx,dx], fs.NodeStatus.FIXED_VALUE)
    graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.MultiFlowRouter(9.)])
    graph.base_levels = np.flatnonzero(terrain.rim | terrain.ocean)
    cutter = fs.SPLEroder(graph, k, .5, 1.)
    creep = fs.DiffusionADIEroder(grid, .0018 if rock_faces else .006)
    initiation = 92_000. if rock_faces else 37_000.
    height = ground.copy()
    for age in range(0, years, step):
        dt = min(step, years-age)
        height += dt * u
        hydraulic = np.where(terrain.water, terrain.level, height)
        graph.update_routes(hydraulic)
        discharge = np.maximum(graph.accumulate(terrain.rain) - initiation, 0.)
        height -= cutter.erode(hydraulic, discharge, dt)
        height -= creep.erode(height, dt)
        terrain.constrain(height)
        if years >= 500_000 and (age // step) % 250 == 0:
            print(f"Fine tributaries: {age / 1e6:.3f} Myr", flush=True)
        height[fixed] = ground[fixed]
    return height


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("sample", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--kind", choices=("uplift", "structure", "trunks", "growth", "growth-irregular",
                                        "growth-coupled", "growth-divided", "growth-foldbelt", "growth-faulted",
                                        "growth-weathered", "growth-space", "growth-soil", "growth-thrust",
                                        "piedmont", "talus", "talus-routed", "denudation"),
                     required=True)
    cli.add_argument("--years", type=int, default=6_000_000)
    cli.add_argument("--step", type=int, default=8000)
    cli.add_argument("--handoff", type=Path)
    cli.add_argument("--from-bake", type=Path)
    cli.add_argument("--spread", type=float, default=1200., help="Piedmont transport radius in metres.")
    cli.add_argument("--rebound", type=float, default=1., help="Fraction of pre-erosion relief restored by uplift.")
    cli.add_argument("--exposure", type=float, default=.44, help="Integrated crest weathering for the denudation trial.")
    cli.add_argument("--exposure-support", type=float, default=0., help="Average rock exposure over this distance in metres.")
    cli.add_argument("--strike-slip", type=float, default=0., help="Move the exposed rock along distributed faults.")
    cli.add_argument("--highland-slip", action="store_true",
                     help="Fade strike slip down to the sediment-covered piedmont.")
    cli.add_argument("--talus-angle", type=float,
                     help="Mobilize loose material on slopes above this angle, in degrees.")
    cli.add_argument("--checkpoint", type=Path, help="Save and resume an offline regional evolution.")
    cli.add_argument("--mesh", choices=("jittered", "blue-noise"), default="jittered",
                     help="Sampling pattern for the irregular regional process.")
    cli.add_argument("--massive-rock", action="store_true",
                     help="Retain mapped fractures without repeated vertical bed boundaries in the thrust trial.")
    cli.add_argument("--variable-headwaters", action="store_true",
                     help="Let channel initiation depend on local rock strength in irregular growth.")
    cli.add_argument("--lateral-rate", type=float, default=0.,
                     help="Allow bank retreat throughout the growth of the massif.")
    cli.add_argument("--migrating-uplift", action="store_true",
                     help="Uplift neighbouring blocks at different times while keeping the same cumulative uplift.")
    cli.add_argument("--debris-flows", action="store_true", help="Include steep headwater scour while the massif grows.")
    cli.add_argument("--buried-relief", type=float, default=0.,
                     help="Fraction of the residual broad massif buried before uplift starts.")
    args = cli.parse_args()
    if args.years <= 0 or args.step <= 0 or not 0 < args.rebound <= 2 or (args.kind == "trunks" and args.handoff is None):
        cli.error("Use positive time controls and provide the planet handoff for the trunk trial.")
    if (args.mesh != "jittered" or args.variable_headwaters) and (
            not args.kind.startswith("growth-") or args.kind in ("growth-space", "growth-soil")):
        cli.error("Blue-noise sampling and variable headwaters require an irregular regional evolution.")
    if args.massive_rock and args.kind != "growth-thrust":
        cli.error("The massive-rock control compares the layered thrust trial.")
    if not np.isfinite(args.lateral_rate) or args.lateral_rate < 0 or (
            args.lateral_rate > 0 and args.kind != "growth-thrust"):
        cli.error("Use finite, nonnegative lateral erodibility in the thrust trial.")
    if args.migrating_uplift and args.kind != "growth-thrust":
        cli.error("Migrating uplift needs the thrust trial.")
    if args.debris_flows and args.kind != "growth-thrust":
        cli.error("Use the headwater scour control with thrust growth.")
    if not 0. <= args.buried_relief <= 1. or (args.buried_relief and args.kind != "growth-thrust"):
        cli.error("Use buried relief between zero and one with thrust growth.")
    if not np.isfinite(args.strike_slip) or (
            args.highland_slip and (args.kind != "denudation" or not args.strike_slip)):
        cli.error("Highland slip needs a finite displacement and the denudation trial.")
    if args.talus_angle is not None and (not args.kind.startswith("talus") or not 15 < args.talus_angle < 65):
        cli.error("The talus trial takes a critical angle between 15 and 65 degrees.")
    t = Terrain(args.sample)
    start = time.monotonic()
    handoff = json.loads(args.handoff.read_text()) if args.handoff else None
    if args.kind in ("piedmont", "denudation") or args.kind.startswith("talus"):
        if args.from_bake is None or args.spread <= 0 or args.exposure <= 0 or args.exposure_support < 0:
            cli.error("Use a completed regional bake and a positive transport radius.")
        with np.load(args.from_bake) as coarse:
            if args.kind == "piedmont":
                h = spread_piedmont(t, coarse["height"], args.spread)
                effect = {"piedmontSpreadM": args.spread}
            elif args.kind == "denudation":
                starting = coarse["height"]
                deformation = {}
                if args.strike_slip:
                    starting, deformation = deform_fault_blocks(t, starting, args.strike_slip,
                                                                highland_only=args.highland_slip)
                h, effect = denude_crests(t, starting, args.exposure, args.exposure_support)
                effect.update(deformation)
            else:
                h, effect = talus_redistribution(t, coarse["height"], args.years, args.step,
                                                flush=args.kind == "talus-routed", angle=args.talus_angle)
                effect["talusCriticalDegrees"] = args.talus_angle
        summary = json.loads(args.from_bake.with_suffix(".json").read_text())
        summary.update(effect, parentKind=summary["kind"], parentAgeYears=summary["years"])
    else:
        checkpoint = None
        if args.checkpoint is not None:
            if not args.kind.startswith("growth-"):
                cli.error("Use a checkpoint with irregular or SPACE growth.")
            if args.checkpoint.resolve() == args.output.resolve():
                cli.error("The checkpoint must have its own filename.")
            args.checkpoint.parent.mkdir(exist_ok=True, parents=True)
            digest = hashlib.sha256()
            parameters = (args.kind, args.years, args.step, args.rebound, args.mesh, args.massive_rock,
                          args.variable_headwaters, args.lateral_rate, args.migrating_uplift, args.debris_flows,
                          args.buried_relief)
            digest.update(repr(parameters).encode())
            code = Path(__file__).parent
            for item in (args.sample, args.sample.with_suffix(".json"), Path(__file__),
                         code / "run.py", code / "forcing.py", code / "process_mesh.py", code / "lateral_bedrock.py"):
                with item.open("rb") as data:
                    digest.update(hashlib.file_digest(data, "sha256").digest())
            checkpoint = (args.checkpoint, digest.hexdigest())
        h, summary = regional_evolution(t, args.kind, args.years, args.step, handoff, args.rebound, checkpoint,
                                        mesh_sampling=args.mesh, layered_thrust=not args.massive_rock,
                                        variable_headwaters=args.variable_headwaters, lateral_rate=args.lateral_rate,
                                        migrating_uplift=args.migrating_uplift, debris_flows=args.debris_flows,
                                        buried_relief=args.buried_relief)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    np.savez(args.output, height=h.astype("<f4"), initial=t.base)
    summary.update(kind=args.kind, gridM=t.dx, seconds=time.monotonic()-start, maximumM=float(h.max()))
    if args.kind != "denudation":
        summary.update(years=args.years, stepYears=args.step)
    if args.kind == "growth-thrust":
        summary["layeredRock"] = not args.massive_rock
    args.output.with_suffix(".json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
