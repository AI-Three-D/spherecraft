from pathlib import Path
import json
import sys
import numpy as np

sys.path.insert(0,"tools/valley-lab/oracle")
from planet_cascade import find_corridor, main_reach
from run import Terrain

p=Path("/private/tmp/spherecraft-spawn")
t=Terrain(p/"outer-32km/lakes.f32")
raw=json.loads((p/"feedback-32-handoff/lakes.json").read_text())
native=t.base.astype(float)
regional=np.fromfile(p/"32km-fault-corrected-fixed-valleys-regional-height.f32",dtype="<f4").reshape(native.shape)
for surface,h in (("native",native),("regional",regional)):
    for anchor in (58216,62760):
        reach=main_reach(raw,anchor)
        reach[-1]={**reach[-1],"b":[16384.,-3648.],"leaves":False}
        for cap in (16.,30.):
            try:
                route=find_corridor(t,h,reach,shore_clearance=24.,width=4200.,cut_limit=cap,port_slack=2600.)
            except ValueError as error:
                print(surface,anchor,cap,str(error),flush=True)
                continue
            coords=(np.array(np.unravel_index(route[[0,-1]],h.shape)).T-(len(h)-1)/2)*t.dx
            print(surface,anchor,cap,len(route),coords.tolist(),h.ravel()[route[[0,-1]]].tolist(),flush=True)
            np.save(p/f"survey-port-{surface}-{anchor}.npy",route)
            break
