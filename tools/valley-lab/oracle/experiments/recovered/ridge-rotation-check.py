from pathlib import Path
import json
import sys
import numpy as np
from scipy.ndimage import gaussian_filter, minimum_filter, map_coordinates
sys.path.insert(0,"tools/valley-lab/oracle")
from spawn_reference import ridge_sinuosity, DX
root=Path("/private/tmp/spherecraft-spawn")
observed=root/"spawn-graded-references"
candidate=root/"spawn-fault-debris-cut-budget"
datasets=[(observed,name) for name in ("beni","madre","huallaga")]+[(candidate,"sharedBedGrade")]
result={}
for folder, key in datasets:
    data=json.loads((folder/"metrics.json").read_text())["series"][key]["render"]
    size, pitch=data["size"],data["spacing"]
    z=np.memmap(folder/f"{key}.f32","<f4","r",shape=(size,size,5))[::DX//pitch,::DX//pitch,0]
    y,x=np.indices(z.shape,dtype=float) - (len(z)-1)*.5
    disk=np.hypot(y,x) < (len(z)-1)*.46
    scores=[]
    for angle in (0., 13., 27., 41., 57., 72.):
        c,s=np.cos(np.deg2rad(angle)),np.sin(np.deg2rad(angle))
        h=map_coordinates(z,np.array([c*y+s*x,c*x-s*y])+(len(z)-1)*.5,order=1,mode="nearest")
        smooth=gaussian_filter(h,48./DX)
        regional=gaussian_filter(minimum_filter(smooth,size=2*round(2400./DX)+1),390./DX)
        massif=(gaussian_filter(h-regional,180./DX)>220.)&disk
        m=ridge_sinuosity(smooth,massif,DX)
        scores.append({"angle":angle,**m})
    result[key]=scores
print(json.dumps(result,indent=2))
