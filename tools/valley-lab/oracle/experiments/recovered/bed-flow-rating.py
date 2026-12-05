"""Solve shallow water on a 2 m spawn river surface with fixed end stages."""
import json
import sys
from pathlib import Path

import numpy as np
from landlab import NodeStatus, RasterModelGrid
from landlab.components import OverlandFlow

root = Path("/private/tmp/spherecraft-spawn")
folder = root / "spawn-peer-pools-channel-detail"
series = "sharedBedGrade-comparison-channel"
manifest = json.loads((folder / "metrics.json").read_text())
size = manifest["series"][series]["render"]["size"]
all_ground = np.memmap(folder/f"{series}.f32", dtype="<f4", mode="r", shape=(size,size,5))
pitch, half = 2., 104
i0 = size//2
a = all_ground[i0-half:i0+half+1, i0-half:i0+half+1]
side = len(a)
land = a[:,:,0].astype(float)
wet = a[:,:,1] > -1e8
stage = np.where(wet,a[:,:,1],-1.e9)
film = 1.e-5
duration = float(sys.argv[1]) if len(sys.argv) > 1 else 1800.
drawdowns = [0., .55, 1.1] if len(sys.argv) <= 2 else [float(item) for item in sys.argv[2:]]
report = {}
for drawdown in drawdowns:
    grid = RasterModelGrid((side, side), xy_spacing=pitch)
    rim = grid.boundary_nodes
    z = grid.add_field("topographic__elevation", land.ravel(), at="node", copy=True)
    core = np.zeros(grid.number_of_nodes,dtype=np.int8)
    core[grid.core_nodes] = 1
    h = grid.add_field("surface_water__depth",
                       np.where(wet,np.maximum(stage-land-drawdown,0.),0.).ravel(),at="node",copy=True)
    opening = rim[h[rim] > film]
    forest_wall = np.setdiff1d(rim, opening)
    grid.status_at_node[forest_wall]=NodeStatus.CLOSED
    process = OverlandFlow(grid, h_init=film, mannings_n=.038, steep_slopes=True)
    q = grid.at_link["surface_water__discharge"]
    link = grid.active_links
    tail, head = grid.nodes_at_link.T
    sign = core[head[link]]-core[tail[link]]
    boundary = link[sign != 0]
    sign = sign[sign!=0] * pitch
    flow_in, flow_out, time, cubic = 0., 0., 0., 0.
    v0 = float(h[grid.core_nodes].sum() * pitch*pitch)
    steady = []
    while time < duration:
        step = min(process.calc_time_step(), duration-time)
        process.run_one_step(step)
        time += step
        flow = q[boundary] * sign
        qin,qout = flow[flow>0].sum(),-flow[flow<0].sum()
        flow_in += float(qin * step)
        flow_out += float(qout * step)
        if time > duration*.75:
            steady.append((qin,qout,step))
    data = np.array(steady)
    mean = np.average(data[:,:2], weights=data[:,2], axis=0)
    balance = float(h[grid.core_nodes].sum() * pitch*pitch)-v0-flow_in+flow_out
    threshold = .10
    body = h.reshape(a.shape[:2]) > threshold
    stats = {"drawdownM": drawdown, "timeSeconds": time, "hydraulicNodeCount": int(core.sum()),
             "openBoundaryNodes": len(opening), "meanInOutM3s": mean.tolist(), "relativeMassError": abs(balance)/(flow_in+v0),
             "above10cmAreaM2": float(body.sum()*pitch*pitch), "waterBaselineAreaM2": float(wet.sum()*pitch*pitch),
             "highWaterDetachedM2":float((body&~wet).sum()*pitch*pitch), "flowVolumesM3": [flow_in,flow_out]}
    report[str(drawdown)] = stats
    print(json.dumps(stats),flush=True)
    np.savez(root/f"bed-flow-drawdown-{drawdown}.npz",depth=h.reshape(land.shape), ground=land, wet=wet)
(root/"bed-flow-rating.json").write_text(json.dumps(report,indent=2)+"\n")
