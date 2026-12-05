"""Audit the local watershed's east port through an independent game survey."""
from pathlib import Path
import json
import sys

import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates
from scipy.spatial import cKDTree

sys.path.insert(0,"tools/valley-lab/oracle")
from network_floor import smootherstep
from planet_cascade import grade_constrained_path

p=Path("/private/tmp/spherecraft-spawn")
sample=p/"sea-corridor-survey/lakes.f32"
meta=json.loads(sample.with_suffix(".json").read_text())
width,dx=meta["size"],meta["spacing"]
origin=np.asarray(meta["originSouthEastM"])
sea=meta["seaLevel"]
data=np.memmap(sample,"<f4","r",shape=(width,width,13))
raw,authored,level,relative,owner=np.moveaxis(data[:,:,:5],-1,0)
lodged=(owner>=0)&(relative<1)
wet=lodged&(authored<level)
ocean=authored<=sea
margin=1-smootherstep((relative.astype(float)-1.02)/.22)
shore=np.where(owner>=0,margin,0)
height=raw+(authored-raw)*shore
height[wet]=level[wet]
height[ocean]=sea
drawn=height.copy()
axis=(np.arange(width)-(width-1)/2)*dx
coords=np.meshgrid(axis+origin[0],axis+origin[1],indexing="ij")
points=np.stack(coords,axis=-1).reshape(-1,2)
trace=json.loads((p/"sea-continuation.json").read_text())["path"]
line=np.array([[e["south"],e["east"]] for e in trace])
offset=np.stack([np.r_[coords[0].ravel(),coords[1].ravel()].reshape(2,-1)[i] for i in (0,1)])
archive=p/"massif/fault-corrected-fixed-valleys.npz"
coarse=json.loads(archive.with_suffix(".json").read_text())["gridM"]
with np.load(archive) as z:
    offset_grid=z["height"].astype(float)-z["initial"]
coverage=(len(offset_grid)-1)*coarse/2-np.max(abs(points),axis=1)
transfer=map_coordinates(offset_grid,points.T/coarse+(len(offset_grid)-1)/2,order=3,mode="nearest")
height+=np.where(wet|ocean,0,transfer.reshape(height.shape)*smootherstep(coverage.reshape(height.shape)/2750.))
floor=np.where(lodged,level,sea)
height[~(wet|ocean)]=np.maximum(height[~(wet|ocean)],floor[~(wet|ocean)]+.01)
port=np.asarray([-7024.,16384.])
start=tuple(np.rint((port-origin)/dx+(width-1)/2).astype(int))
parent_stage=540.0844821875506
source_z=[float(drawn[start]),float(height[start])]
line=np.concatenate(([port],line))
inlets=height[start],drawn[start]
for name,h in (("native",drawn),("regional",height)):
    for radius,limit in [(3000.,16.),(5500.,16.),(5500.,30.)]:
        d=cKDTree(line).query(points)[0].reshape(h.shape)
        allowed=(d<radius)&(~wet|ocean)
        allowed[[0,-1],:]=False
        allowed[:,[0,-1]]=False
        end=(d<radius)&ocean&allowed
        ends=np.flatnonzero(end)
        if not len(ends):
            print(name,radius,limit,"No authored ocean within this corridor",flush=True)
            continue
        if not allowed[start]:
            print(name,radius,limit,"The inlet is inside a lake",flush=True)
            continue
        geometry=gaussian_filter(h,72./dx)
        receiver=np.unravel_index(ends[0],h.shape)
        try:
            route,stage=grade_constrained_path(geometry,allowed,start,receiver,dx,limit,
                                                receiving_lake=end,receiving_stage=sea,
                                                inlet_level=parent_stage,return_stage=True)
        except ValueError as e:
            print(name,radius,limit,source_z,str(e),flush=True)
            continue
        xz=points[route]
        result={"ground":name,"corridorRadiusM":radius,"maxBudgetM":limit,"surveyM":dx,
                "portSouthEastM":port.tolist(),"snappedInletM":xz[0].tolist(),"outletM":xz[-1].tolist(),
                "endingLake":bool(wet.ravel()[route[-1]]),"endingAtSea":bool(ocean.ravel()[route[-1]]),
                "waterRiseM":float(np.max(np.diff(stage),initial=0)),
                "minimumGradeStageM":float(stage[0]),"seaM":sea,"lengthM":float(np.linalg.norm(np.diff(xz,axis=0),axis=1).sum()),
                "worstCutM":float(np.max(geometry.ravel()[route]-stage)),"sourceGroundM":source_z}
        (p/f"sea-continuation-{name}-result.json").write_text(json.dumps(result,indent=2)+"\n")
        np.savez(p/f"sea-continuation-{name}-route.npz",course=xz,stage=stage)
        print(json.dumps(result),flush=True)
        break
