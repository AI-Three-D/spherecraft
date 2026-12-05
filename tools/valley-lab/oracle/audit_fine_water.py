"""Audit water-footprint changes under a hypothetical interpolated teacher delta.

This is not a runtime integration. It compares aligned sampled terrain at two
resolutions, holds existing wet beds fixed at fine samples, and reports new or
lost water under the sampled lake/sea rules. Sub-grid shoreline continuity,
actual runtime masks, drainage and future lake budgets remain unverified.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import map_coordinates
from fine_water_guard import constrain_fine,graded_fine_guard


def digest(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def footprint(height,level,rel,owner,sea):
    ocean=height<=sea
    lake=(owner>=0)&(rel<1.)&(height<level)&~ocean
    return ocean,lake


def audit(before,after,authored,level,rel,owner,sea):
    ocean_auth,lake_auth=footprint(authored,level,rel,owner,sea)
    original=ocean_auth|lake_auth
    # The hypothetical consumer respects supplied wet beds exactly.
    output=np.where(original,authored,after)
    ocean_before,lake_before=footprint(before,level,rel,owner,sea)
    ocean_after,lake_after=footprint(output,level,rel,owner,sea)
    preexisting=ocean_before|lake_before;result=ocean_after|lake_after
    added=~preexisting&result;lost=preexisting&~result
    depth=np.where(ocean_after,sea-output,np.where(lake_after,level-output,0.))
    return {'authoredWetSamples':int(original.sum()),'inputWaterDisagreementSamples':int(np.count_nonzero(original!=preexisting)),
        'addedWetSamples':int(added.sum()),'addedSeaSamples':int(np.count_nonzero(added&ocean_after)),
        'addedLakeSamples':int(np.count_nonzero(added&lake_after)),
        'addedDeeperThan4cmSamples':int(np.count_nonzero(added&(depth>.04))),
        'maxAddedDepthM':float(np.max(depth[added])) if added.any() else 0.,
        'lostWetSamples':int(lost.sum()),'originalWetBedChangedSamples':int(np.count_nonzero(output[original]!=authored[original]))},added


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('coarse_sample',type=Path);p.add_argument('fine_sample',type=Path)
    p.add_argument('teacher',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    cm=json.loads(args.coarse_sample.with_suffix('.json').read_text());fm=json.loads(args.fine_sample.with_suffix('.json').read_text())
    for key in ('lat','lon','radius','seaLevel'):
        if cm[key]!=fm[key]:raise ValueError('samples do not share world projection')
    cn,fn=cm['size'],fm['size'];ratio=cm['spacing']/fm['spacing']
    if ratio!=round(ratio) or ratio<1 or cn%2!=1 or fn%2!=1:raise ValueError('samples need aligned odd-sized grids')
    ratio=int(ratio);span=(cn-1)*ratio
    if span>fn-1 or (fn-1-span)%2:raise ValueError('fine sample does not contain the coarse window')
    c=np.memmap(args.coarse_sample,dtype='<f4',mode='r',shape=(cn,cn,13))
    f=np.memmap(args.fine_sample,dtype='<f4',mode='r',shape=(fn,fn,13));offset=(fn-1-span)//2
    shared=f[offset:offset+span+1:ratio,offset:offset+span+1:ratio]
    if not np.allclose(shared[:,:,:4],c[:,:,:4],atol=1e-4,rtol=0) or not np.array_equal(shared[:,:,4]>=0,c[:,:,4]>=0):
        raise ValueError('fine and coarse samples disagree on shared terrain or water')
    target=np.load(args.teacher);coarse_before=target['before'].astype(float);coarse_after=target['after'].astype(float)
    if coarse_before.shape!=(cn,cn) or coarse_after.shape!=(cn,cn):raise ValueError('teacher grid size mismatch')
    fine=f[offset:offset+span+1,offset:offset+span+1];raw,auth,level,rel,owner=(fine[:,:,i].astype(float) for i in range(5))
    shore=np.clip((rel-1.02)/.22,0.,1.);shore=np.where(owner>=0,1.-shore**2*(3.-2.*shore),0.)
    base=raw*(1.-shore)+auth*shore
    source_ocean,source_lake=footprint(auth,level,rel,owner,cm['seaLevel']);base[source_ocean|source_lake]=auth[source_ocean|source_lake]
    if not np.allclose(base[::ratio,::ratio],coarse_before,atol=.0002,rtol=0):raise ValueError('teacher and fine input heights differ')
    axis=np.arange(span+1,dtype=float)/ratio;yy,xx=np.meshgrid(axis,axis,indexing='ij')
    delta=map_coordinates(coarse_after-coarse_before,[yy,xx],order=1,mode='nearest',prefilter=False)
    counts,added=audit(base,base+delta,auth,level,rel,owner,cm['seaLevel'])
    wet=source_ocean|source_lake
    # This candidate floor prevents new sea/lake water without ever raising
    # the original terrain. It is an experiment, not yet a runtime mask.
    floor=np.full(base.shape,cm['seaLevel']+.04)
    contained=(owner>=0)&(rel<1.)
    floor[contained]=np.maximum(floor[contained],level[contained]+.04)
    guarded=constrain_fine(base,base+delta,wet,floor)
    guarded_counts,_=audit(base,guarded,auth,level,rel,owner,cm['seaLevel'])
    graded,graded_info=graded_fine_guard(base,base+delta,wet,floor,fm['spacing'],max_correction_grade=.5)
    graded_counts,_=audit(base,graded,auth,level,rel,owner,cm['seaLevel'])
    original_candidate=np.where(wet,auth,base+delta)
    raised=guarded-original_candidate
    threshold=np.tan(np.deg2rad(35.));new_steep=0;affected_pairs=0;max_grade=0.
    for axis in (0,1):
        candidate_grade=np.abs(np.diff(original_candidate,axis=axis))/fm['spacing']
        guarded_grade=np.abs(np.diff(guarded,axis=axis))/fm['spacing']
        adjacent=np.maximum(np.take(raised,range(raised.shape[axis]-1),axis=axis),
                            np.take(raised,range(1,raised.shape[axis]),axis=axis))>.001
        affected_pairs+=int(adjacent.sum())
        new_steep+=int(np.count_nonzero(adjacent&(candidate_grade<=threshold)&(guarded_grade>threshold)))
        if adjacent.any():max_grade=max(max_grade,float(np.max(guarded_grade[adjacent])))
    result={'scope':'16 m sampled footprint under bilinear coarse-delta interpolation and hypothetical exact preservation of existing wet samples; not runtime validation',
        'coarseSampleSHA256':digest(args.coarse_sample),'fineSampleSHA256':digest(args.fine_sample),
        'teacherSHA256':digest(args.teacher),'scriptSHA256':digest(Path(__file__)),
        'guardSourceSHA256':digest(Path(__file__).with_name('fine_water_guard.py')),
        'coarseSpacingM':cm['spacing'],'fineSpacingM':fm['spacing'],'widthM':span*fm['spacing'],**counts,
        'guarded':{**guarded_counts,'changedDrySamples':int(np.count_nonzero(raised>.001)),
            'maxRestoredHeightM':float(np.max(raised)),'affectedNeighbourPairs':affected_pairs,
            'newNeighbourSlopesOver35Degrees':new_steep,'maxAffectedNeighbourGrade':max_grade,
            'changedSamplePositionsSE':[((int(y)-span/2)*fm['spacing'],(int(x)-span/2)*fm['spacing'])
                for y,x in np.argwhere(raised>.001)],
            'note':'sampled guards only; no continuous-mask, corner, LOD, drainage, or runtime validation'},
        'gradedGuard':{**graded_counts,**graded_info,'maxCorrectionGradeSetting':.5,
            'note':'bounds correction gradients only where feasible; not total terrain slope or a runtime guarantee'}}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
