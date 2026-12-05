"""Compare independently guarded 2 m tiles within one sampled shoreline region.

The global delta bound is checked against the coarse source and its bilinear
interpolant; this does not establish a world parent, cube-face, LOD or runtime
shoreline contract.
"""
import argparse
import hashlib
import json
from pathlib import Path
import numpy as np
from audit_fine_water import audit
from fine_water_guard import graded_fine_guard,guarded_tile


def digest(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('detail',type=Path);p.add_argument('output',type=Path);p.add_argument('--sea',required=True,type=float)
    p.add_argument('--max-bound',type=float,default=None)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    detail=json.loads(args.detail.read_text());samples=detail.get('samples')
    if not samples or Path(samples['path']).name!=samples['path'] or detail['patchCount']!=1:raise ValueError('one exported patch is required')
    path=args.detail.parent/samples['path'];spacing=detail['patchSpacingM'];side=round(detail['patchWidthM']/spacing)+1
    if path.stat().st_size!=side*side*7*4 or digest(path)!=samples['sha256']:raise ValueError('patch checksum mismatch')
    data=np.memmap(path,dtype='<f4',mode='r',shape=(side,side,7))
    before,after,wet_raw,floor,level,rel,owner=(data[:,:,i].astype(float) for i in range(7))
    if not np.isin(wet_raw,(0.,1.)).all():raise ValueError('invalid wet mask')
    wet=wet_raw.astype(bool)
    bound=detail['maxCoarseAbsDeltaM']+1e-5 if args.max_bound is None else args.max_bound
    if not np.isfinite(bound) or bound<detail['maxCoarseAbsDeltaM']:raise ValueError('bound does not cover the coarse delta')
    width=25;center=side//2;lo=center-width//2;hi=lo+width;shift=2
    left,li=guarded_tile(before,after,wet,floor,spacing,(lo,hi,lo,hi),max_delta_m=bound,max_correction_grade=.5)
    right,ri=guarded_tile(before,after,wet,floor,spacing,(lo,hi,lo+shift,hi+shift),max_delta_m=bound,max_correction_grade=.5)
    shared=np.abs(left[:,shift:]-right[:,:-shift])
    full,_=graded_fine_guard(before,after,wet,floor,spacing,max_correction_grade=.5)
    independent=np.abs(left-full[lo:hi,lo:hi])
    left_water,_=audit(before[lo:hi,lo:hi],left,before[lo:hi,lo:hi],level[lo:hi,lo:hi],rel[lo:hi,lo:hi],owner[lo:hi,lo:hi],args.sea)
    result={'scope':'two overlapping same-projection 2 m tiles from one sampled shoreline; no runtime, LOD or complete lake audit',
        'detailSHA256':digest(args.detail),'samplesSHA256':digest(path),'scriptSHA256':digest(Path(__file__)),
        'guardSHA256':digest(Path(__file__).with_name('fine_water_guard.py')),'spacingM':spacing,
        'tileWidthM':(width-1)*spacing,'overlapWidthM':(width-1-shift)*spacing,
        'globalDeltaBoundM':bound,'left':li,'right':ri,'overlapMaxDifferenceM':float(shared.max()),
        'fullRegionMaxDifferenceM':float(independent.max()),'leftWater':left_water}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
