from pathlib import Path
import json
import sys
import numpy as np
from scipy.ndimage import gaussian_filter, minimum_filter
from scipy.spatial import cKDTree

sys.path.insert(0, "tools/valley-lab/oracle")
from floor import drainage
from forcing import Forcing
from planet_cascade import local_runoff, YEAR
from run import Terrain
from spawn_water import cell_points
from watershed_teacher import regional_upland

root=Path("/private/tmp/spherecraft-spawn")
name=sys.argv[1]
sample=Path("/private/tmp/spherecraft-oracle-fine/lakes.f32")
t=Terrain(sample, forcing=Forcing(regional_transport=True))
h,_=regional_upland(root/"massif"/f"{name}.npz",t,t.base.astype(float),1.,
                    spill_domain=root/"inner-parent/lakes.f32",gradual_shores=True,smoothing_m=22.)
h=gaussian_filter(h,22/t.dx)
r=local_runoff(t)
_, flow, downstream, order=drainage(t,h,unit_flux=r,fixed=np.flatnonzero(t.water))
xy=cell_points(h.shape,t.dx)
regional=gaussian_filter(minimum_filter(h,size=2*round(950/t.dx)+1),165/t.dx)
relief=(h-regional).ravel()
highland=r.ravel()*t.dx**2*np.clip((relief-95)/280,0,1)
for i in order[::-1]:
    j=downstream[i]
    if i!=j:
        highland[j]+=highland[i]
# Retain the courses that already carry headwater runoff at the control
# transect. Group candidates sharing the same lower river and direction.
candidate=np.flatnonzero((np.max(abs(xy),axis=1)<5500)&(flow>.07*YEAR)&(flow<.85*YEAR)&
                         (highland>.022*YEAR)&(relief<110.)&(~t.water.ravel()))
candidates=sorted(candidate,key=lambda i:-highland[i])
chosen=[]
known=[]
for i in candidates[::7]:
    route=[int(i)]
    while downstream[route[-1]]!=route[-1]:
        route.append(int(downstream[route[-1]]))
    if t.water.flat[route[-1]]:
        continue
    path=xy[route]
    arc=np.r_[0,np.cumsum(np.linalg.norm(np.diff(path,axis=0),axis=1))]
    if arc[-1]<4100 or any(reg.query(path)[0].min()<180 for reg in known):
        continue
    known.append(cKDTree(path))
    first=flow[i]/YEAR
    values=[float(v) for v in xy[i]]
    final=flow[route[-1]]/YEAR
    steep=h.ravel()[route[:-1]]-h.ravel()[route[1:]]
    chosen.append({"source":values,"exit":xy[route[-1]].tolist(),"localQ":float(first),"exitQ":float(final),
                   "highlandQ":float(highland[i]/YEAR),"length":float(arc[-1]),
                   "positiveRisesM":float(np.maximum(-steep,0).sum())})
    if len(chosen)>=8:
        break
print(json.dumps(chosen,indent=2))
