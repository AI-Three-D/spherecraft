from pathlib import Path
import json
import sys

import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, map_coordinates, minimum_filter, spline_filter

sys.path.insert(0, "tools/valley-lab/oracle")
from forcing import coordinates
from network_floor import smootherstep
from run import Terrain

root=Path("/private/tmp/spherecraft-spawn/massif")
parent, dest, slip_arg = sys.argv[1:]
slip=float(slip_arg)
sample=Terrain(Path("/private/tmp/spherecraft-oracle-coarse/lakes.f32"))
dx=sample.dx
with np.load(root/f"{parent}.npz") as terrain:
    rock=terrain["height"].astype(float)
    raw=terrain["initial"]
x,y=coordinates(rock.shape,dx)
sx,sy=.82,.5723635
along=sx*x+sy*y
across=sx*y-sy*x
province=gaussian_filter(sample.samples[...,7].astype(float),420./dx)
mapped=province-np.median(province)
mapped/=max(.12,np.percentile(abs(mapped),92.))
# Two inflections on the exposed fault trace. Province boundaries move
# the local strike while the edges blend back to the undeformed domain.
bend=860*np.tanh((along+1650.)/2750.)-940*np.tanh((along-2050.)/2200.)+240*mapped
cross=across-bend
south,east=np.gradient(cross,dx)
band=np.tanh((cross+2290.)/630.)-.94*np.tanh((cross+410.)/410.)
band+=.88*np.tanh((cross-1740.)/490.)-.78*np.tanh((cross-4330.)/710.)
shore=distance_transform_edt(~sample.water,sampling=dx)
base=gaussian_filter(minimum_filter(rock,size=2*round(1900./dx)+1),410./dx)
relief=gaussian_filter(np.maximum(rock-base,0.),180./dx)
exposure=smootherstep((relief-65.)/235.)*smootherstep((shore-95.)/515.)
extent=np.maximum(abs(y),abs(x))
exposure*=smootherstep(((len(rock)-1)*dx/2-extent)/2300.)
coefficient=.5*band*exposure*slip/dx
velocity=tuple(spline_filter(v,order=3) for v in (-east*coefficient,south*coefficient))
index=np.indices(rock.shape,dtype=float)
def step(points):
    return np.stack([map_coordinates(v,points,order=3,prefilter=False,mode="nearest") for v in velocity])
pos=index.copy()
for _ in range(16):
    a=step(pos)
    pos-=step(pos-a/32.)/16.
height=map_coordinates(rock,pos,order=3,mode="nearest")
height[~sample.active]=rock[~sample.active]
sample.constrain(height)
destination=root/f"{dest}.npz"
np.savez(destination,height=height.astype("<f4"),initial=raw)
m=json.loads((root/f"{parent}.json").read_text())
m.update(kind="denudation", parentKind=m["kind"], curvedFaultSlipM=slip,
         maximumTranslationM=float(np.max(np.hypot(*(pos-index)))*dx),
         authorLakeHeightErrorM=float(np.max(abs(height[sample.water]-rock[sample.water]))))
destination.with_suffix(".json").write_text(json.dumps(m,indent=2)+"\n")
print(m)
