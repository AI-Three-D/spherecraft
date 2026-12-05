"""Measure sampled lake storage without inferring an outlet or catchment.

Every wet sample is treated as a vertical column covering one local sample
cell. Its spherical area uses the local gnomonic projection Jacobian. The
result is a resolution-dependent approximation, not a complete basin survey.
"""
import argparse
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from lake_storage import SampledLakeStorage
from parentInflow import sha


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('survey',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    meta=json.loads((args.survey/'report.json').read_text());n=meta['size']
    if not isinstance(n,int) or n<3 or not np.isfinite([meta['spacingM'],meta['radiusM'],meta['levelM']]).all() or min(meta['spacingM'],meta['radiusM'])<=0:
        raise ValueError('invalid survey dimensions')
    for name in ('sample.f32','owner.u32'):
        if sha(args.survey/name)!=meta['filesSHA256'][name]:raise ValueError('survey checksum mismatch')
    raw=np.fromfile(args.survey/'sample.f32',dtype='<f4')
    owner=np.fromfile(args.survey/'owner.u32',dtype='<u4')
    if raw.size!=n*n*13 or owner.size!=n*n:raise ValueError('survey array dimensions do not match report')
    raw=raw.reshape(n,n,13);owner=owner.reshape(n,n)
    if not np.isfinite(raw).all():raise ValueError('survey contains nonfinite samples')
    auth,level,rel,slot=(raw[:,:,i] for i in (1,2,3,4))
    wet=(auth>meta['seaLevelM'])&(slot>=0)&(rel<1)&(auth<level)
    if np.any((owner!=0)!=wet):raise ValueError('survey ownership and wet mask differ')
    target=owner==meta['index']
    if int(target.sum())!=meta['targetWetSamples'] or not target.any() or np.max(np.abs(level[target]-meta['levelM']))>.04:
        raise ValueError('surveyed lake owner or stage differs from report')
    centre=np.asarray(meta['centre'],dtype=float);a1=np.asarray(meta['a1'],dtype=float);a2=np.asarray(meta['a2'],dtype=float)
    if any(v.shape!=(3,) or not np.isfinite(v).all() for v in (centre,a1,a2)):
        raise ValueError('invalid survey projection')
    determinant=abs(np.linalg.det(np.stack([centre,a1,a2])))
    if determinant<.9 or determinant>1.1:raise ValueError('degenerate survey projection')
    row,col=np.nonzero(target);pitch=meta['spacingM'];radius=meta['radiusM']
    x=(col-(n-1)/2)*pitch/radius;y=(row-(n-1)/2)*pitch/radius
    vector=centre[None,:]+x[:,None]*a1[None,:]+y[:,None]*a2[None,:]
    area=pitch**2*determinant/np.linalg.norm(vector,axis=1)**3
    bed=auth[target].astype(float);stage=float(meta['levelM'])
    lake=SampledLakeStorage(bed,area,stage)
    direct=float(np.sum((stage-bed)*area))
    if not np.isclose(lake.volume[-1],direct,rtol=1e-11,atol=1e-7):raise RuntimeError('sampled storage integration mismatch')
    boundary=int(target[0,:].sum()+target[-1,:].sum()+target[1:-1,0].sum()+target[1:-1,-1].sum())
    if boundary!=meta['targetBoundaryWetSamples']:raise ValueError('survey boundary count differs')
    oracle=Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'
    result={'scope':'sampled vertical-column estimate at the supplied level; not verified complete extent, catchment, spill or outlet',
        'surveyReportSHA256':sha(args.survey/'report.json'),
        'sourceSHA256':{Path(__file__).name:sha(Path(__file__)),'lake_storage.py':sha(oracle/'lake_storage.py')},
        'lakeIndex':meta['index'],'waterManifestSHA256':meta['waterManifestSHA256'],'spacingM':pitch,
        'stageM':stage,'sampledWetColumns':int(target.sum()),'sampledBoundaryWetColumns':boundary,
        'sampledAreaM2':float(area.sum()),'sampledStorageM3':direct,
        'maxSampledDepthM':float(np.max(stage-bed)),
        'outletStatus':'unverified','catchmentStatus':'unverified'}
    args.output.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result,indent=2))


if __name__=='__main__':main()
