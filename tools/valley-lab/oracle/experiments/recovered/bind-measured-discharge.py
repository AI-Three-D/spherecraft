"""Replay a measured water-surface drop using the local 2 m river field."""
from pathlib import Path
import json

import numpy as np
from scipy.spatial import cKDTree

p = Path("/private/tmp/spherecraft-spawn")
src = p/"spawn-peer-pools-channel-detail"
out = p/"spawn-flow-grade"
out.mkdir(exist_ok=True)
meta = json.loads((src/"metrics.json").read_text())
meta["series"] = {k:v for k,v in meta["series"].items() if not k.startswith("sharedBedGrade")}
meta.pop("sharedBedGrade",None)
for name in ("proto.f32", "comparison-channel.f32", "naturalForField.f32"):
    dst = out/name
    if not dst.exists():
        dst.symlink_to(src/name)
profile = json.loads((src/"stations.json").read_text())
s = np.asarray(profile["path"])
arc = np.r_[0.,np.linalg.norm(np.diff(s,axis=0),axis=1).cumsum()]
tree = cKDTree(s)
_, i = tree.query([[-5658.,7031.],[-6000.,7304.]])
a,b = arc[i]
grad = next(r for r in json.loads((src/"sharedBedGrade-stages.json").read_text()) if r["rid"]==47)
near = cKDTree(grad["path"]).query(s)[1]
water = np.asarray(grad["stage"])[near]
base = np.asarray(profile["stage"])
fall = .0166*np.clip((arc-a)/(b-a),0.,1.)
onward = arc>=a
new = base.copy()
new[onward] = np.minimum(base[onward],water[onward]-fall[onward])
new = np.minimum.accumulate(new)
profile["stage"] = new.tolist()
meta["flowGradeControl"] = {"lengthM": float(b-a), "measuredDischargeM3s": .955,
                            "headDropM": .0166, "startSouthEastM": s[i[0]].tolist(),
                            "endSouthEastM": s[i[1]].tolist(), "maximumStageAdjustmentM": float(np.max(base-new))}
(out/"stations.json").write_text(json.dumps(profile,separators=(",",":")))
(out/"metrics.json").write_text(json.dumps(meta,indent=2)+"\n")
print(meta["flowGradeControl"])
