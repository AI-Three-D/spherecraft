from pathlib import Path
import json
import sys

import numpy as np
from scipy.spatial import cKDTree

sys.path.insert(0,"tools/valley-lab/oracle")
from network_floor import smootherstep
from run import Terrain

p=Path("/private/tmp/spherecraft-spawn")
old=p/"massif"/"sharp-cover-extended.npz"
new=p/"massif"/(sys.argv[1]+".npz")
out=p/"massif"/(sys.argv[2]+".npz")
t=Terrain(Path("/private/tmp/spherecraft-oracle-coarse/lakes.f32"))
base=t.base.astype(float)
with np.load(old) as data:
    former=data["height"].astype(float)-data["initial"]
with np.load(new) as data:
    candidate=data["height"].astype(float)-data["initial"]
assert former.shape==candidate.shape==base.shape
station=json.loads((p/"outer-direct-grade-survey/stations.json").read_text())
streams=[station,*[r for r in station["feeders"] if r.get("drawsWater",True)]]
axis=(np.arange(len(base))-(len(base)-1)/2)*t.dx
points=np.stack(np.meshgrid(axis,axis,indexing="ij"),axis=-1).reshape(-1,2)
fixed=np.column_stack((points,np.zeros(len(points))))
guard=np.zeros(len(points))
for reach in streams:
    path=np.asarray(reach["path"])
    if reach.get("parentRoute") or reach is station:
        width, halo=192., 860.
    else:
        width, halo=92., 570.
    dist,i=cKDTree(path).query(points,distance_upper_bound=width+halo)
    close=np.flatnonzero(np.isfinite(dist))
    stage=np.asarray(reach["stage"])[i[close]]
    terrain_h=(base+former).ravel()[close]
    lowland=1.-smootherstep((terrain_h-stage-22.)/115.)
    weight=(1.-smootherstep((dist[close]-width)/halo))*lowland
    guard[close]=np.maximum(guard[close],weight)
mixed=base+former*guard.reshape(base.shape)+candidate*(1-guard.reshape(base.shape))
t.constrain(mixed)
np.savez(out,height=mixed.astype("<f4"),initial=base.astype("<f4"))
meta=json.loads(new.with_suffix(".json").read_text())
meta.update(antecedentValleySource=old.name, antecentReachRegistry="outer-direct-grade-survey",
            retainedValleyKm2=float((guard>.98).sum()*t.dx**2/1e6),
            blendedValleyKm2=float((guard>.01).sum()*t.dx**2/1e6))
out.with_suffix(".json").write_text(json.dumps(meta,indent=2)+"\n")
print(json.dumps(meta))
