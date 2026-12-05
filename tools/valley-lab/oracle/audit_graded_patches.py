"""Apply the graded water guard to independently sampled 2 m patches.

Patches overlap; totals are not unique samples. Boundary-limited patches,
continuous surfaces, runtime water masks, LODs and drainage remain unverified.
"""
import argparse
import hashlib
import json
from pathlib import Path
import numpy as np
from audit_fine_water import audit
from fine_water_guard import graded_fine_guard


def digest(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('detail',type=Path);p.add_argument('output',type=Path);p.add_argument('--sea',type=float,required=True)
    p.add_argument('--center-width',type=float,default=None)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    detail=json.loads(args.detail.read_text());samples=detail.get('samples')
    if not samples or Path(samples['path']).name!=samples['path']:raise ValueError('missing or invalid sample export')
    path=args.detail.parent/samples['path'];side=round(detail['patchWidthM']/detail['patchSpacingM'])+1
    expected=detail['patchCount']*side*side*7*4
    if path.stat().st_size!=expected or digest(path)!=samples['sha256'] or samples['stride']!=7:
        raise ValueError('patch samples do not match report')
    data=np.memmap(path,dtype='<f4',mode='r',shape=(detail['patchCount'],side,side,7))
    reports=[];threshold=np.tan(np.deg2rad(35.));spacing=detail['patchSpacingM']
    if args.center_width is not None:
        cells=args.center_width/spacing
        if not np.isfinite(cells) or cells<0 or cells!=round(cells) or round(cells)%2:
            raise ValueError('center width must be an even number of grid intervals')
        margin=(detail['patchWidthM']-args.center_width)/2
        if margin<detail['maxCoarseAbsDeltaM']/.5+spacing:
            raise ValueError('center lacks the global correction-support halo')
    for i,patch in enumerate(data):
        before,after,wet_value,floor,level,rel,owner=(patch[:,:,k].astype(float) for k in range(7))
        if not np.isin(wet_value,(0.,1.)).all():raise ValueError('invalid wet sample')
        wet=wet_value.astype(bool);guarded,info=graded_fine_guard(before,after,wet,floor,spacing,max_correction_grade=.5)
        stats,_=audit(before,guarded,before,level,rel,owner,args.sea)
        unguarded=np.where(wet,before,after);change=np.abs(guarded-unguarded);steep=0
        for axis in (0,1):
            prev=np.abs(np.diff(unguarded,axis=axis))/spacing;now=np.abs(np.diff(guarded,axis=axis))/spacing
            affected=np.maximum(np.take(change,range(side-1),axis=axis),np.take(change,range(1,side),axis=axis))>.001
            steep+=int(np.count_nonzero(affected&(prev<=threshold)&(now>threshold)))
        edge=bool(np.any(change[0,:]>.001) or np.any(change[-1,:]>.001) or np.any(change[:,0]>.001) or np.any(change[:,-1]>.001))
        center=None
        if args.center_width is not None:
            cside=round(args.center_width/spacing)+1;start=(side-cside)//2;sl=np.s_[start:start+cside,start:start+cside]
            correction=(guarded-after)[sl];center_unresolved=0;center_max=0.
            for dy,dx in ((1,0),(0,1),(1,1),(1,-1)):
                ay=slice(max(0,-dy),min(cside,cside-dy));by=slice(max(0,dy),min(cside,cside+dy))
                ax=slice(max(0,-dx),min(cside,cside-dx));bx=slice(max(0,dx),min(cside,cside+dx))
                grade=np.abs(correction[ay,ax]-correction[by,bx])/(spacing*np.hypot(dy,dx))
                center_unresolved+=int(np.count_nonzero(grade>.5+1e-9))
                if grade.size:center_max=max(center_max,float(grade.max()))
            center={'widthM':args.center_width,'haloM':margin,'globalSupportBoundM':detail['maxCoarseAbsDeltaM']/.5,
                'unresolvedCorrectionEdges':center_unresolved,'maxCorrectionGrade':center_max,
                'note':'only the discrete 2 m correction support is bounded; continuous shoreline and runtime remain unverified'}
        reports.append({'index':i,**stats,**info,'newTerrainSlopesOver35Degrees':steep,'changeTouchesPatchEdge':edge,'center':center})
    result={'scope':'overlapping 2 m patches, graded sample guard; not complete shoreline, runtime, LOD, or drainage',
        'detailSHA256':digest(args.detail),'samplesSHA256':digest(path),'scriptSHA256':digest(Path(__file__)),
        'guardSHA256':digest(Path(__file__).with_name('fine_water_guard.py')),'patchCount':len(reports),'spacingM':spacing,
        'summary':{'patchesWithAddedWater':sum(r['addedWetSamples']>0 for r in reports),
            'patchesWithChangedWetBed':sum(r['originalWetBedChangedSamples']>0 for r in reports),
            'patchesWithUnresolvedCorrectionEdges':sum(r['unresolvedCorrectionEdges']>0 for r in reports),
            'patchesWithNewSteepTerrainPairs':sum(r['newTerrainSlopesOver35Degrees']>0 for r in reports),
            'patchesWithChangesAtBoundary':sum(r['changeTouchesPatchEdge'] for r in reports),
            'maxCorrectionGrade':max((r['maxCorrectionGrade'] for r in reports),default=0.),
            'maxSupportM':max((r['supportM'] for r in reports),default=0.)},'patches':reports}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result['summary'],indent=2))


if __name__=='__main__':main()
