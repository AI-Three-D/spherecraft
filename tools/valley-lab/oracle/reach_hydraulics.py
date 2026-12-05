"""Measure discharge and water balance on a game river bed with Landlab OverlandFlow."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import label
from scipy.spatial import cKDTree

from spawn_scores import read_surface


def sample_reach(folder, series, half):
    metadata, field, pitch = read_surface(folder, series)
    radius = round(half / pitch)
    centre = len(field) // 2
    if radius < 2 or centre < radius:
        raise ValueError("The reach window must fit inside the rendered field.")
    window = slice(centre-radius, centre+radius+1)
    height, stage = np.moveaxis(field[window, window, :2], -1, 0).astype(float)
    edge = np.zeros_like(height, dtype=bool)
    edge[[0, -1], :] = edge[:, [0, -1]] = True
    openings, count = label(edge & (stage > height + 1.e-5), np.ones((3, 3)))
    if count != 2:
        raise ValueError(f"Expected one entering and one leaving channel. Found {count} separate wet boundaries.")
    origin = np.asarray(metadata["series"][series]["render"].get("originSouthEastM", [0., 0.]))
    stations = json.loads((folder / "stations.json").read_text())
    tree = cKDTree(stations["path"])
    positions = np.asarray([np.argwhere(openings == group).mean(axis=0) for group in (1, 2)])
    physical = origin + (positions-radius) * pitch
    _, along = tree.query(physical)
    if along[0] == along[1]:
        raise ValueError("Could not resolve downstream direction at the open boundaries.")
    upstream = int(np.argmin(along)) + 1
    q = np.asarray(stations["q"])[np.sort(along)]
    return height, stage, pitch, openings, upstream, q


def hydraulic_trial(height, stage, pitch, openings, upstream, head, seconds, roughness):
    from landlab import NodeStatus, RasterModelGrid
    from landlab.components import OverlandFlow

    film = 1.e-5
    grid = RasterModelGrid(height.shape, xy_spacing=pitch)
    grid.add_field("topographic__elevation", height.ravel(), at="node", copy=True)
    depth = grid.add_field("surface_water__depth", np.maximum(stage-height, 0.).ravel(), at="node", copy=True)
    depth[openings.ravel() == upstream] += head
    rim = grid.boundary_nodes
    grid.status_at_node[rim[openings.flat[rim] == 0]] = NodeStatus.CLOSED
    flow = OverlandFlow(grid, h_init=film, mannings_n=roughness, steep_slopes=True)
    discharge = grid.at_link["surface_water__discharge"]
    core = np.zeros(grid.number_of_nodes, dtype=np.int8)
    core[grid.core_nodes] = 1
    tail, tip = grid.nodes_at_link.T
    links = grid.active_links
    direction = core[tip[links]] - core[tail[links]]
    boundary = links[direction != 0]
    direction = direction[direction != 0] * pitch
    area = pitch**2
    original = depth[grid.core_nodes].sum() * area
    duration = 0.
    total = np.zeros(2)
    settled = np.zeros(2)
    settled_seconds = 0.
    while duration < seconds:
        dt = min(flow.calc_time_step(), seconds - duration)
        flow.run_one_step(dt)
        flux = discharge[boundary] * direction
        volume = dt * np.array([flux[flux > 0].sum(), -flux[flux < 0].sum()])
        total += volume
        duration += dt
        recent = min(dt, max(0., duration - .75*seconds))
        settled += volume * recent / dt
        settled_seconds += recent
    balance = depth[grid.core_nodes].sum() * area - original - total[0] + total[1]
    wet = stage > -1.e8
    inundated = depth.reshape(height.shape) > .10
    return {"upstreamHeadRiseM": head, "timeSeconds": duration, "nodeCount": int(core.sum()),
            "meanInOutM3s": (settled / settled_seconds).tolist(), "volumeInOutM3": total.tolist(),
            "relativeMassError": float(abs(balance) / (total[0] + original)),
            "wetAreaAbove10cmM2": float(inundated.sum() * area),
            "floodedOutsideInitialWetMaskM2": float(np.count_nonzero(inundated & ~wet) * area)}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--series", default="sharedBedGrade-comparison-channel")
    cli.add_argument("--half-width", type=float, default=208.)
    cli.add_argument("--seconds", type=float, default=3600.)
    cli.add_argument("--manning", type=float, default=.038)
    cli.add_argument("--head-rise", type=float, nargs="+", default=[0.])
    args = cli.parse_args()
    if not all(np.isfinite(value) and value > 0. for value in (args.half_width, args.seconds, args.manning)):
        cli.error("Use finite positive dimensions, duration and Manning roughness.")
    if not all(np.isfinite(head) and head >= 0. for head in args.head_rise):
        cli.error("Use finite, nonnegative upstream head controls.")
    height, stage, pitch, openings, upstream, routed = sample_reach(args.folder, args.series, args.half_width)
    report = {"series": args.series, "bedPitchM": pitch, "halfWidthM": (len(height)-1)*pitch/2,
              "manning": args.manning, "plannedBoundaryDischargesM3s": routed.tolist(), "trials": []}
    for head in args.head_rise:
        trial = hydraulic_trial(height, stage, pitch, openings, upstream, head, args.seconds, args.manning)
        report["trials"].append(trial)
        print(json.dumps(trial), flush=True)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
