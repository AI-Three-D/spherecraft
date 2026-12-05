"""Compare only the prepared inputs on two overlapping same-projection windows.

This does not evolve erosion or certify cross-projection, cube-face or LOD seams.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from teacher_grid_game import load_game_grid
from residual_warp import prepare_relief


def sha(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('first',type=Path);p.add_argument('second',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    a,ma=load_game_grid(args.first);b,mb=load_game_grid(args.second)
    if any(ma[k]!=mb[k] for k in ('lat','lon','radius','spacing','size','worldFingerprint')):
        raise ValueError('windows must share world, projection, size and pitch')
    delta=(np.asarray(mb.get('originSouthEastM',[0.,0.]))-np.asarray(ma.get('originSouthEastM',[0.,0.])))/a.dx
    if np.any(delta!=np.rint(delta)):raise ValueError('sample lattices are not aligned')
    shift_y,shift_x=delta.astype(int);n=a.base.shape[0];side=round(4096/a.dx)+1
    lo_y,hi_y=max(0,shift_y),min(n,n+shift_y);lo_x,hi_x=max(0,shift_x),min(n,n+shift_x)
    if min(hi_y-lo_y,hi_x-lo_x)<side:raise ValueError('insufficient overlap')
    ya,xa=(lo_y+hi_y-side)//2,(lo_x+hi_x-side)//2;yb,xb=ya-shift_y,xa-shift_x
    sa=np.s_[ya:ya+side,xa:xa+side];sb=np.s_[yb:yb+side,xb:xb+side]
    left,_=prepare_relief(a);right,_=prepare_relief(b)
    raw=np.abs(a.base[sa]-b.base[sb]);result=np.abs(left.height[sa]-right.height[sb])
    result_record={'scope':'preparation only, same projection and sample lattice; no erosion or LOD validation',
        'firstSHA256':sha(args.first),'secondSHA256':sha(args.second),'scriptSHA256':sha(Path(__file__)),
        'preparationSHA256':sha(Path(__file__).with_name('residual_warp.py')),'sharedWidthM':(side-1)*a.dx,
        'inputMaxDifferenceM':float(raw.max()),'preparedMaxDifferenceM':float(result.max()),
        'preparedMeanDifferenceM':float(result.mean()),'preparedP95DifferenceM':float(np.quantile(result,.95))}
    args.output.write_text(json.dumps(result_record,indent=2)+'\n');print(json.dumps(result_record,indent=2))


if __name__=='__main__':main()
