"""Check overlapping independent windows of the example-based pivot."""
import argparse
import hashlib
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from drainage_guard import preserve_drainage
from example_detail import spherical_detail
from exampleDemPivot import taper
from real_dem_prior import features
from realDemPivot import DEM_NAMES,load_reference
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig,load_game_grid


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def solve(path,patches):
    grid,meta=load_game_grid(path,GameGridConfig(max_cut_m=60.,max_fill_m=60.))
    coarse,_=features(grid.base,grid.water);gy,gx=np.gradient(coarse,grid.dx)
    factor=np.clip(np.hypot(gx,gy)/.35,0.,1.);factor=factor*factor*(3.-2.*factor)
    detail=spherical_detail(grid,meta,patches)*factor*taper(grid.water,grid.dx,384.)
    proposal=grid.base+np.clip(detail,-60.,60.);grid.constrain(proposal)
    flow=StochasticFlow(grid,0.,0.);flow.height=grid.base.astype('f4').astype(float);flow.route()
    guarded=preserve_drainage(grid,proposal,flow.receiver.reshape(grid.base.shape),max_change_m=60.,minimum_drop_fraction=.25)
    return grid,meta,proposal,guarded


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('references',type=Path);p.add_argument('first',type=Path);p.add_argument('second',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    patches=[]
    for name in DEM_NAMES:
        h,wet=load_reference(args.references/(name+'.npz'));coarse,_=features(h,wet)
        patches.append(np.where(wet,0.,h-coarse)*taper(wet,64.,384.))
    a,ma,pa,ga=solve(args.first,patches);b,mb,pb,gb=solve(args.second,patches)
    for key in ('lat','lon','radius','worldFingerprint'):
        if ma.get(key)!=mb.get(key):raise ValueError('windows have different projections or worlds')
    if a.dx!=b.dx or a.base.shape!=b.base.shape:raise ValueError('windows have different grids')
    origin_a=np.asarray(ma.get('originSouthEastM',[0,0]),dtype=float);origin_b=np.asarray(mb.get('originSouthEastM',[0,0]),dtype=float)
    shift=(origin_b-origin_a)/a.dx
    if not np.allclose(shift,np.rint(shift),atol=1e-9,rtol=0):raise ValueError('windows do not share a lattice')
    shift=np.rint(shift).astype(int);first=[];second=[];margin=16
    for size,delta in zip(a.base.shape,shift):
        lo=max(margin,margin+delta);hi=min(size-margin,size-margin+delta)
        if hi<=lo:raise ValueError('no overlap after excluding feature halos')
        first.append(slice(lo,hi));second.append(slice(lo-delta,hi-delta))
    sa,sb=tuple(first),tuple(second)
    if not np.array_equal(a.water[sa],b.water[sb]):raise ValueError('overlap water masks differ')
    def diff(x,y):
        d=np.abs(x[sa]-y[sb]);return {'meanM':float(d.mean()),'p95M':float(np.percentile(d,95)),'maxM':float(d.max(initial=0))}
    result={'scope':'independent local windows, single projection; not a cube-face or water authority test',
        'firstSampleSHA256':sha(args.first),'secondSampleSHA256':sha(args.second),
        'referenceSHA256':{name:sha(args.references/(name+'.npz')) for name in DEM_NAMES},'sourceSHA256':sha(Path(__file__)),
        'shiftCells':shift.tolist(),'excludedHaloCells':margin,'sharedSamples':int(a.base[sa].size),
        'input':diff(a.base,b.base),'proposal':diff(pa,pb),'guarded':diff(ga,gb)}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
