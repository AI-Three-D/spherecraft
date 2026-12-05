import json
import sys
from pathlib import Path

import numpy as np
from scipy.ndimage import map_coordinates

sys.path.insert(0, "tools/valley-lab/oracle")
from run import Terrain
from spawn_reference import planform

root = Path("/private/tmp/spherecraft-spawn")
folder = root / sys.argv[1]
out = root / f"{folder.name}-channel-detail"
out.mkdir(exist_ok=True)
metadata = json.loads((folder / "metrics.json").read_text())
stations = json.loads((folder / "stations.json").read_text())
t = Terrain(Path("/private/tmp/spherecraft-oracle-fine/lakes.f32"))
path = np.array(stations["path"])
stage = np.array(stations["stage"])
width = 2 * np.array(stations["half_water"])
q = np.array(stations["q"])
arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
bends = np.array(planform(path, width, stage)["bends"])
mid = bends[:, 3:5].mean(axis=1)
pick = np.clip(np.searchsorted(arc, mid), 0, len(arc)-1)
rise = abs(np.interp(mid+350., arc, stage)-np.interp(mid-350.,arc,stage))/700
fit = (rise < .003) & (q[pick] > .32) & (np.max(abs(path[pick]), axis=1) < 7550)
choices = np.flatnonzero(fit)
score = np.clip(bends[:,1], .1, 1.65) * np.sqrt(q[pick]) / np.maximum(1., bends[:,0]/15.)
key = choices[np.argmax(score[choices])]
k = pick[key]
aim_from = max(0, int(np.searchsorted(arc, arc[k]-200.)))
y0, x0 = (2*np.rint(path[k]/2)).astype(float)
radius, pitch = 768, 2
axis = np.arange(-radius, radius + 1., pitch)
yy, xx = np.meshgrid(axis+y0, axis+x0, indexing="ij")
xy = np.array([yy/t.dx+(len(t.base)-1)/2, xx/t.dx+(len(t.base)-1)/2])
z = map_coordinates(t.base, xy, order=1, mode="nearest")
levels = z*0. - 1.e9
humidity, temp, province = (map_coordinates(t.samples[...,i], xy, order=1, mode="nearest") for i in (5,6,7))
np.stack([z,levels,temp,humidity,province],axis=-1).astype("<f4").tofile(out/"comparison-channel.f32")
for name in ("proto.f32", "naturalForField.f32", "stations.json"):
    dst=out/name
    if not dst.exists():
        dst.symlink_to(folder/name)
metadata["series"]={"proto":metadata["series"]["proto"]}
first = path[aim_from] - path[k]
yaw = float(np.arctan2(first[1],first[0]))
pose = [yaw, max(200.,13.*width[k]), float(path[k,1]-x0), float(path[k,0]-y0), float(1.75*width[k])]
metadata["series"]["comparison-channel"]={
    "render":{"size":len(axis), "spacing":pitch, "originSouthEastM":[y0,x0]},
    "groundPose":pose,"detailFocus": pose[2:4], "views":["ground"]}
metadata["channelDetail"]={"locationSouthEastM":[y0,x0],"arcM":float(arc[k]),"widthM":float(width[k]),
                            "dischargeM3s":float(q[k]),"reachGradient":float(rise[key]),"dimensionsInChannelWidths": True}
(out/"metrics.json").write_text(json.dumps(metadata,indent=2)+"\n")
print(metadata["channelDetail"])
