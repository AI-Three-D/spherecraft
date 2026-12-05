from pathlib import Path
import json
import sys
import time

import numpy as np

sys.path.insert(0,"tools/valley-lab/oracle")
from forcing import Forcing
from planet_cascade import find_corridor, main_reach
from run import Terrain
from watershed_teacher import regional_upland

p = Path("/private/tmp/spherecraft-spawn")
native=p/"outer-32km/lakes.f32"
t=Terrain(native, forcing=Forcing(regional_transport=True))
name=sys.argv[1]
f=p/"massif"/f"{name}.npz"
h,_=regional_upland(f,t,t.base.astype(float),1.,spill_domain=native,gradual_shores=True,smoothing_m=22.)
h.astype("<f4").tofile(p/f"32km-{name}-regional-height.f32")
for label, cell in [("feedback-32-handoff",62760),("outer-native-handoff",None),("outer-evolved-handoff",None)]:
    a=json.loads((p/label/"lakes.json").read_text())
    reach=main_reach(a,anchor=cell)
    if not reach:
        print(label,"no branches",flush=True)
        continue
    for width, slack in [(1450,1500), (2300,2600)]:
        start=time.monotonic()
        try:
            route = find_corridor(t,h,reach,shore_clearance=24.,width=width,cut_limit=16.,port_slack=slack)
        except ValueError as error:
            print(label, width, slack, str(error), flush=True)
            continue
        a,b=(np.array(np.unravel_index(route[[0,-1]],h.shape)).T - (len(h)-1)/2)*t.dx
        print(label, len(route), reach[0]["cell"], reach[0]["discharge"], width, slack,
              a.tolist(), b.tolist(), time.monotonic()-start, flush=True)
        break
