from pathlib import Path
import json
import sys
import numpy as np
from scipy.ndimage import map_coordinates
from scipy.spatial import cKDTree

root=Path("/private/tmp/spherecraft-spawn")
candidate=root/sys.argv[1]
detail=root/(sys.argv[1]+"-channel-detail")
drawn=detail/"sharedBedGrade-comparison-channel.f32"
m=json.loads((detail/"metrics.json").read_text())
view=m["series"]["sharedBedGrade-comparison-channel"]
pitch=view["render"]["spacing"]
size=view["render"]["size"]
origin=np.asarray(view["render"]["originSouthEastM"])
z=np.memmap(drawn,"<f4","r",shape=(size,size,5))[...,0]
yaw,dist,x,y,clearance=view["groundPose"]
major=np.array([np.sin(yaw)*dist+x,np.cos(yaw)*dist+y])
def cropped(a,b):
    return np.rint(np.asarray([b,a])/pitch+(size-1)/2).astype(int)
eye=np.array([major[0],z[tuple(cropped(*major))]+clearance,major[1]])
look=np.array([x,z[tuple(cropped(x,y))]+20,y])
forward=look-eye; forward/=np.linalg.norm(forward)
right=np.cross(forward,[0.,1.,0.]);right/=np.linalg.norm(right)
up=np.cross(right,forward)
raw=json.loads((candidate/"stations.json").read_text())
reaches=[raw,*[b for b in raw["feeders"] if b.get("drawsWater",True)]]
path=np.concatenate([r["path"] for r in reaches])
ids=np.concatenate([np.full(len(r["path"]),47+i) for i,r in enumerate(reaches)])
tree=cKDTree(path)
ground=np.load(candidate/"natural.npz")["height"]
spec=m["fieldGround"]; s=spec["size"]; p=spec["spacing"]
before=np.memmap(candidate/"naturalForField.f32","<f4","r",shape=(s,s,2))[...,0]
def sample(field,pts,pitch):
    return map_coordinates(field, pts.T/pitch+(len(field)-1)/2,order=1,mode="nearest")
for k in range(2,len(sys.argv),2):
    i,j=map(float,sys.argv[k:k+2])
    ray=forward+(2*i/1200-1)/(1.56*720/1200)*right+(1-2*j/720)/1.56*up
    stations=eye+np.arange(6,1800,1.)[:,None]*ray
    sl=stations[:,[2,0]]
    relief=stations[:,1]-sample(z,sl,pitch)
    valid=np.all(abs(sl)<=pitch*(size-2)/2,axis=1)
    hit=np.flatnonzero(valid & (relief<0.))
    if not len(hit):
        print(i,j,"no hit"); continue
    at=sl[hit[0]]; absolute=origin+at
    dist,node=tree.query(absolute)
    point=absolute[None,:]+np.array([[-3,0],[3,0],[0,-3],[0,3],[0,0]])
    natural=sample(ground,point,16)
    floodplain=sample(before,point,p)
    baked=sample(z,point-origin,pitch)
    gradient=lambda e:round(np.degrees(np.arctan(np.hypot(e[1]-e[0],e[3]-e[2])/6)),2)
    print(i,j,np.round(absolute,1),tuple([int(ids[node]),round(dist,1)]),
          [float(np.round(e[-1],2)) for e in (natural,floodplain,baked)],
          [gradient(e) for e in (natural,floodplain,baked)],flush=True)
