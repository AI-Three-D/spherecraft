"""Compare independently solved, overlapping windows of the DEM pivot.

This checks one shared projection and lattice. It does not certify cube-face,
LOD, continuous shoreline or planet-water continuity.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys

import numpy as np
from scipy.ndimage import distance_transform_edt

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from drainage_guard import preserve_drainage
from real_dem_prior import rotated_prediction
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig,load_game_grid


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def solve(path,model):
    grid,meta=load_game_grid(path,GameGridConfig(max_cut_m=60.,max_fill_m=60.))
    prediction=np.clip(rotated_prediction(model,grid.base,grid.water),-60.,60.)
    if grid.water.any():
        distance=distance_transform_edt(~grid.water,sampling=grid.dx)
        t=np.clip(distance/384.,0.,1.);prediction*=t*t*(3.-2.*t)
    prior=grid.base+prediction;grid.constrain(prior)
    flow=StochasticFlow(grid,0.,0.);flow.height=grid.base.astype('f4').astype(float);flow.route()
    guarded=preserve_drainage(grid,prior,flow.receiver.reshape(grid.base.shape),max_change_m=60.,minimum_drop_fraction=.25)
    return grid,meta,prior,guarded


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('first',type=Path);p.add_argument('second',type=Path);p.add_argument('model',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    with np.load(args.model) as file:model={key:file[key].copy() for key in file.files}
    a,ma,pa,ga=solve(args.first,model);b,mb,pb,gb=solve(args.second,model)
    for key in ('lat','lon','radius','worldFingerprint'):
        if ma.get(key)!=mb.get(key):raise ValueError('windows have different projections or worlds')
    if a.dx!=b.dx or a.base.shape!=b.base.shape:raise ValueError('windows have different grids')
    origin_a=np.asarray(ma.get('originSouthEastM',[0,0]),dtype=float)
    origin_b=np.asarray(mb.get('originSouthEastM',[0,0]),dtype=float)
    shift=(origin_b-origin_a)/a.dx
    if not np.allclose(shift,np.rint(shift),atol=1e-9,rtol=0):raise ValueError('windows do not share a lattice')
    shift=np.rint(shift).astype(int);rows,cols=a.base.shape;margin=16
    first_slices=[];second_slices=[]
    for size,delta in zip((rows,cols),shift):
        lo=max(margin,margin+delta);hi=min(size-margin,size-margin+delta)
        if hi<=lo:raise ValueError('no overlap after excluding feature halos')
        first_slices.append(slice(lo,hi));second_slices.append(slice(lo-delta,hi-delta))
    sa,sb=tuple(first_slices),tuple(second_slices)
    if not np.array_equal(a.water[sa],b.water[sb]):raise ValueError('overlap water masks differ')
    def diff(x,y):
        d=np.abs(x[sa]-y[sb]);return {'meanM':float(d.mean()),'p95M':float(np.percentile(d,95)),'maxM':float(d.max(initial=0))}
    result={'scope':'independent local windows, single projection; not a cube-face or water authority test',
        'firstSampleSHA256':sha(args.first),'secondSampleSHA256':sha(args.second),'modelSHA256':sha(args.model),
        'sourceSHA256':sha(Path(__file__)),'shiftCells':shift.tolist(),'excludedHaloCells':margin,
        'sharedSamples':int(a.base[sa].size),'input':diff(a.base,b.base),'prior':diff(pa,pb),'guarded':diff(ga,gb)}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
