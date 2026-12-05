"""Evolve the mature massif with Landlab's fluvial and bedrock landslide models."""
import argparse
from hashlib import file_digest, sha256
import json
from pathlib import Path
from time import monotonic

import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter

from run import Sediment, Terrain
from spawn_massif import load_checkpoint, save_checkpoint


def evolve(terrain, parent_height, years, step, checkpoint):
    from landlab import NodeStatus, RasterModelGrid
    from landlab.components import BedrockLandslider, PriorityFloodFlowRouter

    raw = terrain.base
    terrain.base = parent_height.astype(float)
    lock = terrain.rim | (distance_transform_edt(~terrain.water, sampling=terrain.dx) < 105.)
    reference = terrain.base.copy()
    model = Sediment(terrain, .91e-6, .0028, .8, "fastscape")
    relief = terrain.base - gaussian_filter(terrain.base, 540 / terrain.dx)
    terrain.uplift = np.where(lock, 0., .000033 * np.clip(relief / 180, 0, 1))
    hills = RasterModelGrid(terrain.base.shape, xy_spacing=terrain.dx)
    hills.status_at_node[lock.ravel()] = NodeStatus.FIXED_VALUE
    surface = hills.add_field("topographic__elevation", reference.ravel().copy(), at="node")
    cover = hills.add_field("soil__depth", model.soil.ravel().copy(), at="node")
    rock = hills.add_field("bedrock__elevation", surface - cover, at="node")
    flow = PriorityFloodFlowRouter(hills, flow_metric="D8", separate_hill_flow=True, hill_flow_metric="Quinn")
    slides = BedrockLandslider(hills, angle_int_frict=.72, threshold_slope=.62, cohesion_eff=9000.,
                              landslides_return_time=1_250_000, fraction_fines_LS=.22,
                              max_pixelsize_landslide=180, landslides_on_boundary_nodes=False)
    interval = 24_000
    state = {"height": model.height, "soil": model.soil}
    age, totals = load_checkpoint(checkpoint, state)
    events = int(totals.get("total_events", 0))
    volume = totals.get("total_removed", 0.)
    start = monotonic()
    while age < years:
        next_event = (age//interval + 1)*interval
        dt = min(step, years-age, next_event-age)
        model.advance(dt, terrain.rain)
        model.height[lock] = reference[lock]
        age += dt
        if age == next_event:
            surface[:] = np.where(terrain.water, terrain.level, model.height).ravel()
            cover[:] = model.soil.ravel()
            rock[:] = surface - cover
            flow.run_one_step()
            np.random.seed(74_911 + age//interval)
            slides.run_one_step(interval)
            model.height[:] = surface.reshape(raw.shape)
            model.soil[:] = cover.reshape(raw.shape)
            model.height[lock] = reference[lock]
            model.soil[lock] = 0
            events += int(sum(volume_m3 > 0 for volume_m3 in slides.landslides_volume))
            volume += sum(slides.landslides_volume)
            if age % (interval*10) == 0:
                print(f"Landslides: {age/1e6:.3f} Myr, {events} events", flush=True)
        save_checkpoint(checkpoint, age, dt, {**state, "total_events": events, "total_removed": volume})
    terrain.base = raw
    terrain.constrain(model.height)
    return model.height, {"landslideCount": events, "mobilizedM3": float(volume), "stepYears": step, "years": years,
                          "kind": "talus-landslides", "gridM": terrain.dx, "seconds": monotonic()-start,
                          "wetGroundDifferenceM": float(abs(model.height[terrain.water]-raw[terrain.water]).max(initial=0))}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("sample", type=Path)
    cli.add_argument("parent", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--years", type=int, default=1_200_000)
    cli.add_argument("--step", type=int, default=1000)
    args = cli.parse_args()
    if min(args.years, args.step) <= 0:
        cli.error("Use positive simulation time and timestep.")
    t = Terrain(args.sample)
    with np.load(args.parent) as bake:
        parent = bake["height"]
    if parent.shape != t.base.shape:
        cli.error("The parent and the evolving terrain must share the same lattice.")
    identity = sha256(repr((args.years, args.step)).encode())
    for path in (args.sample, args.sample.with_suffix(".json"), args.parent, Path(__file__), Path(__file__).with_name("run.py")):
        with path.open("rb") as data:
            identity.update(file_digest(data, "sha256").digest())
    args.output.parent.mkdir(exist_ok=True, parents=True)
    h, report = evolve(t, parent, args.years, args.step, (args.output.with_suffix(".checkpoint.npz"), identity.hexdigest()))
    np.savez(args.output, height=h.astype("<f4"), initial=t.base)
    args.output.with_suffix(".json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
