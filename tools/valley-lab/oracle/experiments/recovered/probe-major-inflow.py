from pathlib import Path
import json
import sys
import numpy as np

sys.path.insert(0,"tools/valley-lab/oracle")
from planet_cascade import find_corridor, main_reach
from run import Terrain

p=Path("/private/tmp/spherecraft-spawn")
t=Terrain(p/"outer-32km/lakes.f32")
h=np.fromfile(p/"32km-fault-corrected-fixed-valleys-regional-height.f32",dtype="<f4").reshape(t.base.shape)
raw=json.loads((p/"feedback-32-handoff/lakes.json").read_text())
for anchor in (58216,62760):
    reach=main_reach(raw,anchor)
    for width, slack, capacity in [(3600,1500,16.),(4200,2600,16.),(4600,2900,24.)]:
        try:
            route=find_corridor(t,h,reach,shore_clearance=24.,width=width,cut_limit=capacity,port_slack=slack)
        except ValueError as error:
            print(anchor,width,slack,capacity,str(error),flush=True)
            continue
        coords=(np.array(np.unravel_index(route[[0,-1]],h.shape)).T - (len(h)-1)/2)*t.dx
        print(anchor, len(route), reach[0]["discharge"], width, slack, capacity,
              coords.tolist(), h.ravel()[route[[0,-1]]].tolist(), flush=True)
        np.save(p/f"wide-route-{anchor}.npy",route)
        break
