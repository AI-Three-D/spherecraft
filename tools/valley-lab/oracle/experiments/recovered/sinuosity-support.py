import json
from pathlib import Path
import numpy as np
p=Path("/private/tmp/spherecraft-spawn")
f=p/"spawn-graded-references"
cases={}
candidate=json.loads((p/"spawn-fault-debris-feeder-discharge/stations.json").read_text())
cases["spawn"]=(np.asarray(candidate["path"]),np.asarray(candidate["half_water"])*2,np.asarray(candidate["stage"]))
for label in ("beni","madre","huallaga"):
    with np.load(f/(label+"-line.npz")) as data:
        cases[label]=(data["centre"],data["width"],data["stage"] if "stage" in data.files else None)
for label,(path,w,z) in cases.items():
    s=np.r_[0,np.cumsum(np.linalg.norm(np.diff(path,axis=0),axis=1))]
    score={"medianWidthM":float(np.median(w))}
    for widths in (12,16,24,48):
        centre=np.arange(0.,s[-1],6*np.median(w))
        wide=widths*np.interp(centre,s,w)
        left,right=centre-wide/2,centre+wide/2
        ends=lambda at:np.column_stack([np.interp(at,s,part) for part in path.T])
        take=(left>=0)&(right<=s[-1])&(wide>10.)
        if z is not None:
            grade=abs(np.interp(right,s,z)-np.interp(left,s,z))/wide
            take &= grade <= .008
        good=wide[take]/np.maximum(np.linalg.norm(ends(right[take])-ends(left[take]),axis=1),1.)
        score[widths]=[len(good),float(np.median(good)) if len(good) else None]
    print(label,score)
