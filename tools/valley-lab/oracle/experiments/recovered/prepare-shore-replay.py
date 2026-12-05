import json
from pathlib import Path
import shutil

import numpy as np

p = Path("/private/tmp/spherecraft-spawn")
src = p/"outer-fixed-corridor"
out = p/"outer-corridor-shore"
replay = p/"outer-corridor-shore-depth"
m = json.loads((src/"metrics.json").read_text())
m["series"] = {k:v for k,v in m["series"].items() if not k.startswith("sharedBedGrade")}
m.pop("sharedBedGrade",None)
for folder in (out,replay):
    folder.mkdir(exist_ok=True)
    (folder/"metrics.json").write_text(json.dumps(m))
    for key in m["series"]:
        name = f"{key}.f32"
        if not (folder/name).exists():
            (folder/name).symlink_to(src/name)
if not (out/"stations.json").exists():
    (out/"stations.json").symlink_to(src/"stations.json")
shutil.copyfile(src/"naturalForField.f32",out/"naturalForField.f32")
if not (replay/"naturalForField.f32").exists():
    (replay/"naturalForField.f32").symlink_to(out/"naturalForField.f32")
n = m["fieldGround"]["size"]
dx = m["fieldGround"]["spacing"]
half = (n-1)//2
a = np.memmap(out/"naturalForField.f32",dtype="<f4",mode="r+",shape=(n,n,2))
sample = p/"shore-survey"
info = json.loads((sample/"lake6.json").read_text())
raw = np.memmap(sample/"lake6.f32",dtype="<f4",mode="r",shape=(info["size"],info["size"],13))
r = (info["size"]-1)//2
sy, sx = info["y"]//dx+half, info["x"]//dx+half
width = 28
window = a[sy-width:sy+width+1,sx-width:sx+width+1]
s = raw[r-width*2:r+width*2+1:2,r-width*2:r+width*2+1:2]
fine = (s[:,:,1]<s[:,:,2]) & (s[:,:,3]<1) & (s[:,:,4]>=0)
coarse = window[:,:,1]>-1e8
y,x = np.indices(window.shape[:2])-width
weight = np.clip(1-(np.maximum(abs(y),abs(x))-16)/10.,0.,1.)
old = window.copy()
update = (coarse|fine) & (weight > 0)
window[:,:,0] = np.where(update,(1-weight)*window[:,:,0]+weight*s[:,:,1],window[:,:,0])
window[:,:,1] = np.where(update & (weight>.5),np.where(fine,s[:,:,2],-1e9),window[:,:,1])
native = fine & (((y+sy)%4)==0) & (((x+sx)%4)==0)
np.testing.assert_array_equal(window[native],old[native])
a.flush()
stations = json.loads((src/"stations.json").read_text())
reach = next(r for r in stations["feeders"] if r.get("outletId")==18)
path = np.asarray(reach["path"])
arc = np.r_[0., np.linalg.norm(np.diff(path,axis=0),axis=1).cumsum()]
t = np.clip(1.-abs(arc-470.)/22.,0.,1.)
reach["depth"] = (np.asarray(reach["depth"])+.3*t*t*(3.-2.*t)).tolist()
(replay/"stations.json").write_text(json.dumps(stations,separators=(",",":")))
print({"shoreMaskChanges": int(np.count_nonzero(window[:,:,1]!=old[:,:,1])),
       "targetedDepthStations": int(np.count_nonzero(t))})
