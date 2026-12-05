from pathlib import Path
import json
import sys

import numpy as np
from scipy.spatial import cKDTree

sys.path.insert(0,"tools/valley-lab/oracle")
from run import Terrain
from spawn_handoff_check import load_reaches
from spawn_water import lower_confluence
from watershed_teacher import BasinSurface, fit_branch_stages

p=Path("/private/tmp/spherecraft-spawn")
src=p/"spawn-fault-debris"
site,trunk,branches=load_reaches(src/"stations.json")
stages=json.loads((src/"sharedBedGrade-stages.json").read_text())
ground=np.load(src/"natural.npz")["height"].astype(float)
t=Terrain(Path("/private/tmp/spherecraft-oracle-fine/lakes.f32"))
live=[branch for branch in branches if branch.get("drawsWater",True)]
rid=51
donor=live[rid-48]
baked_trunk=next(record for record in stages if record["rid"]==47)
baked_donor=next(record for record in stages if record["rid"]==rid)
index=cKDTree(baked_trunk["path"]).query(trunk["path"])[1]
trunk["stage"]=np.asarray(baked_trunk["stage"])[index]
ceiling=baked_donor["stage"][-1]-.05
alternative=lower_confluence(t,ground,trunk,donor,ceiling)
print({"oldLengthM":float(np.linalg.norm(np.diff(donor["path"],axis=0),axis=1).sum()),
       "oldDischargeM3s":float(donor["q"][-1]),"targetStageCeilingM":ceiling,"found":alternative is not None},flush=True)
if alternative is None:
    sys.exit(0)
alternate_stage=alternative["stage"][-1]
surface=BasinSurface(t,ground,trunk,1.,gradual_shores=True,point_bars=True)
surface.prepare_floodplain(46.)
fit=fit_branch_stages(surface,[alternative],True)
print({"lengthM":float(np.linalg.norm(np.diff(alternative["path"],axis=0),axis=1).sum()),
       "joinStageM":float(alternate_stage),"fit":fit},flush=True)
alternate=donor | alternative | {"gradedBanks":True}
i=next(i for i,line in enumerate(branches) if line is donor)
out=p/"spawn-fault-debris-lower-join"
out.mkdir(exist_ok=True)
m=json.loads((src/"metrics.json").read_text())
m["series"]={k:v for k,v in m["series"].items() if not k.startswith("sharedBedGrade")}
m.pop("sharedBedGrade",None)
m["lowerConfluence"]={"rid":rid,"newStageM":float(alternate_stage),"fit":fit}
for name in ("naturalForField.f32",*[f"{key}.f32" for key in m["series"]]):
    if not (out/name).exists():
        (out/name).symlink_to(src/name)
raw=json.loads((src/"stations.json").read_text())
raw["feeders"][i]={k:v.tolist() if isinstance(v,(np.ndarray,np.generic)) else v for k,v in alternate.items()}
(out/"stations.json").write_text(json.dumps(raw,separators=(",",":")))
(out/"metrics.json").write_text(json.dumps(m,indent=2)+"\n")
