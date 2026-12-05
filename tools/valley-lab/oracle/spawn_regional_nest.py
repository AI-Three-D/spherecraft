"""Continue a coarse tectonic history on the regional watershed mesh."""
import argparse
import json
from pathlib import Path
from time import monotonic

import fastscapelib as fs
import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, map_coordinates, minimum_filter
from scipy.spatial import cKDTree

from forcing import Forcing, STORM_YEARS, StormHistory, coordinates, field, redistribute_rain
from lateral_bedrock import LateralBedrock
from network_floor import smootherstep
from run import IrregularFastscape, Terrain
from spawn_massif import DebrisFlowFastscape, deform_fault_blocks, load_checkpoint, save_checkpoint
from watershed_teacher import limit_shore_offset


class DirectionalFastscape(IrregularFastscape):
    """Incision depends on the angle between the river and the rock fabric."""

    def set_rock_fabric(self, strength):
        t = self.terrain
        province = gaussian_filter(t.samples[..., 7].astype(float), 680. / t.dx)
        south, east = np.gradient(province, t.dx)
        tangent = [map_coordinates(vector, self.sample_positions, order=1) for vector in (east, -south)]
        magnitude = np.hypot(*tangent)
        support = np.quantile(magnitude[~self.fixed], .60)
        self.fabric = np.divide(tangent, magnitude, out=np.zeros_like(tangent), where=magnitude > 0.)
        self.fabric_strength = strength * magnitude / np.maximum(magnitude + support * .45, 1.e-12)

    def erodibility(self, q):
        base = super().erodibility(q)
        if base is self.k_at_node:
            base = base.copy()
        nodes = np.flatnonzero((q > 0.) & ~self.fixed)
        receiver = self.graph.impl().receivers[nodes, 0]
        edge = self.sample_positions[:, receiver] - self.sample_positions[:, nodes]
        distance = np.hypot(*edge)
        parallel = np.einsum("ij,ij->j", edge, self.fabric[:, nodes]) / np.maximum(distance, 1.e-12)
        directional = self.fabric_strength[nodes] * (2. * parallel**2 - 1.)
        base[nodes] *= np.exp(directional)
        return base


def run(terrain, parent_file, years, step, checkpoint, lateral_rate=0., tectonic_slip=0., mesh="jittered",
        antecedent=None, orographic_strength=0., wind_degrees=0., incision_slope_exponent=1., debris_flows=False,
        directional_rock=0., parent_filter_m=0.):
    dx = terrain.dx
    raw = terrain.base.copy()
    source = json.loads(parent_file.with_suffix(".json").read_text())
    with np.load(parent_file) as data:
        change = data["height"].astype(float) - data["initial"]
    p = source["gridM"]
    if p < dx or (len(change)-1)*p < (len(raw)-1)*dx:
        raise ValueError("The parent must cover the regional mesh at the same or coarser pitch.")
    if parent_filter_m:
        # Only broad features belong to the parent. Finer channels form
        # during this solve without inheriting the parent mesh's facets.
        change = gaussian_filter(change, parent_filter_m / p)
    axis = (np.arange(len(raw)) - (len(raw)-1)/2) * dx/p + (len(change)-1)/2
    points = np.meshgrid(axis, axis, indexing="ij")
    change = map_coordinates(change, points, order=3, mode="nearest")
    shore = distance_transform_edt(~terrain.water, sampling=dx)
    initial = raw + limit_shore_offset(change, shore)
    terrain.constrain(initial)
    x, y = coordinates(raw.shape, dx)
    course = np.zeros_like(terrain.water)
    if antecedent is not None:
        if any(antecedent["site"][key] != terrain.meta[key] for key in ("id", "lat", "lon", "radius")):
            raise ValueError("The antecedent river does not match the regional projection.")
        path = np.asarray(antecedent["path"])
        stage = np.asarray(antecedent["stage"])
        q = np.asarray(antecedent["q"])
        coord = np.column_stack([value.ravel() for value in np.broadcast_arrays(y, x)])
        distance, station = cKDTree(path).query(coord)
        target = (stage[station] - 1.).reshape(raw.shape)
        width = (len(raw) - 1) * dx
        interior = np.max(abs(coord), axis=1).reshape(raw.shape) < width/2 - 3*dx
        # Neighbouring tributaries drain to the old river as the surrounding
        # rock rises. Protect only the channel's surveyed base level.
        course = ((distance.reshape(raw.shape) <= .78*dx) & (q[station].reshape(raw.shape) > .045) &
                  interior & (shore > 95.) & (initial >= target) & (initial - target < 25.))
        initial[course] = target[course]
    terrain.base = initial
    terrain.rim |= shore < 85.
    terrain.rim |= course
    terrain.active = ~(terrain.rim | terrain.water)
    local_floor = minimum_filter(initial, size=2*round(1900/dx)+1)
    relief = gaussian_filter(np.maximum(initial-local_floor, 0), 320/dx)
    hills = smootherstep((relief - 24.)/380.)
    weathering = field(x, y, 4250, 88317)
    # Uplift renews only the interior relief. Alternating wet periods can
    # then move the divides on an otherwise fixed coarse landform.
    terrain.uplift = np.where(terrain.active, .000077*hills*(.76+.68*weathering), 0.)
    strength = gaussian_filter(np.clip(1.37 - terrain.erodibility, 0., 1.), 115/dx)
    terrain.critical_slope = .44 + .32*strength
    terrain.creep_scale = (1.25 - .55*hills) * (1.2 - .44*strength)
    model = IrregularFastscape
    if debris_flows:
        model = DebrisFlowFastscape
    elif directional_rock:
        model = DirectionalFastscape
    process = model(terrain, 1.65e-6, .0043, 7.0, rock_failure=.048,
                    routing="steepest", channel_discharge=47_000., mesh_sampling=mesh)
    if directional_rock:
        process.set_rock_fabric(directional_rock)
    if incision_slope_exponent != 1.:
        # E = K * (sqrt(Q) * slope)^n. The reference steepness keeps the
        # same incision rate at 250,000 m³/year effective runoff and .12 grade.
        process.k_at_node *= 60.**(1. - incision_slope_exponent)
        process.incision = fs.SPLEroder(process.graph, process.k_at_node,
                                      .5 * incision_slope_exponent, incision_slope_exponent)
    lateral = LateralBedrock(process, lateral_rate) if lateral_rate else None
    history = StormHistory(terrain, years, seed=61822)
    state = {"surface": process.surface}
    if process.rock_uplift is not None:
        state["rock_uplift"] = process.rock_uplift
    if orographic_strength:
        state["rain"] = terrain.rain
    age, total = load_checkpoint(checkpoint, state)
    if orographic_strength and age % STORM_YEARS:
        history.current = age // STORM_YEARS
        process.update_rain()
    eroded = total.get("total_lateral_m3", 0.)
    deformation_years = 8 * STORM_YEARS
    pulses = 0 if not tectonic_slip else (years - 1) // deformation_years
    process.age = age
    previous_epoch = -1
    rain_contrast = total.get("total_peak_rain_contrast", 1.)
    prevailing = np.deg2rad(wind_degrees)
    start = monotonic()
    while age < years:
        epoch = age // STORM_YEARS
        dt = min(step, years-age, (epoch+1)*STORM_YEARS - age)
        if history.seek(age, terrain.rain):
            if orographic_strength:
                direction = prevailing + .52 * np.sin(history.tracks[epoch, 2])
                windward = redistribute_rain(terrain.rain, process.raster_surface(), dx, direction, orographic_strength)
                multiplier = np.divide(windward, terrain.rain, out=np.ones_like(windward), where=terrain.rain > 0)
                rain_contrast = max(rain_contrast, float(multiplier.max() / multiplier.min()))
                terrain.rain[:] = windward
            process.update_rain()
        if epoch != previous_epoch and epoch % 8 == 0:
            print(f"Nested regional channels: {age / 1e6:.3f} Myr", flush=True)
        previous_epoch = epoch
        process.advance(dt, terrain.rain)
        if lateral is not None:
            eroded += lateral.advance(dt)
        age += dt
        if pulses and age < years and age % deformation_years == 0:
            bed = process.raster_surface()
            bed, _ = deform_fault_blocks(terrain, bed, tectonic_slip / pulses)
            moved = map_coordinates(bed, process.sample_positions, order=1)
            process.surface[~process.fixed] = moved[~process.fixed]
        save_checkpoint(checkpoint, age, dt, {**state, "total_lateral_m3": eroded,
                                              "total_peak_rain_contrast": rain_contrast})
    height = process.raster_surface()
    return height, raw, {"kind": "growth-nest", "parentKind": source["kind"], "parentPitchM": p,
                         "parentFilterM": parent_filter_m,
                         "gridM": dx, "stepYears": step, "years": years,
                         "meshSampling": mesh, "meshNodes": int(process.surface.size),
                         "lateralErodibility": lateral_rate, "lateralExportM3": eroded,
                         "strikeSlipM": tectonic_slip, "faultPulses": pulses,
                         "orographicStrength": orographic_strength, "windDegrees": wind_degrees,
                         "incisionSlopeExponent": incision_slope_exponent,
                         "debrisFlows": debris_flows,
                         "directionalRock": directional_rock,
                         "strataMotion": "integrated-uplift" if process.rock_uplift is not None else None,
                         "peakEpochRainMultiplierContrast": rain_contrast,
                         "antecedentChannelCells": int(course.sum()),
                         "wetGroundDifferenceM": float(abs(height[terrain.water] - raw[terrain.water]).max(initial=0)),
                         "seconds": monotonic()-start}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("sample", type=Path)
    cli.add_argument("parent", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--years", type=int, default=2_400_000)
    cli.add_argument("--step", type=int, default=1000)
    cli.add_argument("--lateral-rate", type=float, default=0.,
                     help="Enable regional bank retreat with the given lateral erodibility.")
    cli.add_argument("--tectonic-slip", type=float, default=0.,
                     help="Move the terrain cumulatively along the fault zones during the regional history.")
    cli.add_argument("--mesh", choices=("jittered", "blue-noise"), default="jittered")
    cli.add_argument("--antecedent", type=Path,
                     help="Let tributaries evolve around an established river from the same world projection.")
    cli.add_argument("--orographic-strength", type=float, default=0.,
                     help="Redistribute existing seasonal rainfall with evolving windward and lee relief.")
    cli.add_argument("--wind-degrees", type=float, default=0.,
                     help="Direction of prevailing air travel, clockwise from east toward south.")
    cli.add_argument("--incision-slope-exponent", type=float, default=1.,
                     help="Sensitivity to channel steepness, keeping the same equilibrium channel concavity.")
    cli.add_argument("--debris-flows", action="store_true",
                     help="Add scour in steep headwaters that concentrate mobile colluvium.")
    cli.add_argument("--directional-rock", type=float, default=0.,
                     help="Increase incision along the mapped bedrock fabric and reduce it across the fabric.")
    cli.add_argument("--parent-filter-m", type=float, default=0.,
                     help="Transfer the broad parent relief before evolving the finer drainage.")
    args = cli.parse_args()
    if args.years <= 0 or args.step <= 0:
        cli.error("Use a positive duration and timestep.")
    if args.lateral_rate < 0 or not np.isfinite(args.lateral_rate):
        cli.error("Use finite, nonnegative lateral erodibility.")
    if not np.isfinite(args.tectonic_slip) or (args.tectonic_slip and args.years <= 8 * STORM_YEARS):
        cli.error("Use finite fault displacement and a history with at least one fault pulse.")
    if not 0. <= args.orographic_strength <= 2. or not np.isfinite(args.wind_degrees):
        cli.error("Use orographic strength between zero and two and a finite wind direction.")
    if not 1. <= args.incision_slope_exponent <= 3.:
        cli.error("Use an incision slope exponent between one and three.")
    if args.debris_flows and args.incision_slope_exponent != 1.:
        cli.error("The debris-flow trial uses the linear implicit incision law.")
    if not 0. <= args.directional_rock <= 2. or (args.directional_rock and args.debris_flows):
        cli.error("Use directional rock strength between zero and two, in a separate trial from debris flows.")
    if not np.isfinite(args.parent_filter_m) or args.parent_filter_m < 0.:
        cli.error("Use a finite, nonnegative parent filter radius.")
    from hashlib import file_digest, sha256
    identity = sha256(repr((args.years, args.step, args.lateral_rate, args.tectonic_slip, args.mesh,
                             args.orographic_strength, args.wind_degrees, args.incision_slope_exponent,
                             args.debris_flows, args.directional_rock, args.parent_filter_m)).encode())
    paths = [args.sample, args.sample.with_suffix(".json"), args.parent, args.parent.with_suffix(".json"),
             Path(__file__), Path(__file__).with_name("lateral_bedrock.py"), Path(__file__).with_name("run.py"),
             Path(__file__).with_name("spawn_massif.py"), Path(__file__).with_name("process_mesh.py"),
             Path(__file__).with_name("forcing.py")]
    antecedent = None
    if args.antecedent is not None:
        paths.append(args.antecedent)
        antecedent = json.loads(args.antecedent.read_text())
    for path in paths:
        with path.open("rb") as data:
            identity.update(file_digest(data, "sha256").digest())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    checkpoint = (args.output.with_suffix(".checkpoint.npz"), identity.hexdigest())
    terrain = Terrain(args.sample, forcing=Forcing(geology=.31))
    height, raw, summary = run(terrain, args.parent, args.years, args.step, checkpoint,
                               args.lateral_rate, args.tectonic_slip, args.mesh, antecedent,
                               args.orographic_strength, args.wind_degrees, args.incision_slope_exponent,
                               args.debris_flows, args.directional_rock, args.parent_filter_m)
    np.savez(args.output, height=height.astype("<f4"), initial=raw.astype("<f4"))
    args.output.with_suffix(".json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
