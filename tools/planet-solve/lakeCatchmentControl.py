"""Estimate one local lake inflow on a sampled, strictly downhill grid.

This diagnostic does not fill or breach sinks and does not infer a lake outlet.
It excludes unknown inflow from outside the survey, and raster routing may
misclassify terrain between samples. Its result is not a verified catchment or
an authoritative lake water budget.
"""
import argparse
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from climate_water import climate_water
from parentInflow import sha


def downhill_destinations(surface, target, water, spacing):
    h=np.asarray(surface,dtype=float);target=np.asarray(target,dtype=bool);water=np.asarray(water,dtype=bool)
    if h.ndim!=2 or min(h.shape)<3 or target.shape!=h.shape or water.shape!=h.shape or not np.isfinite(h).all() or not np.isfinite(spacing) or spacing<=0 or np.any(target&~water):
        raise ValueError('invalid sampled routing fields')
    rows,cols=h.shape;ids=np.arange(h.size).reshape(h.shape)
    boundary=np.zeros(h.shape,dtype=bool);boundary[[0,-1],:]=True;boundary[:,[0,-1]]=True
    active=~(boundary|water);best=np.zeros(h.shape);receiver=np.full(h.shape,-1,dtype=np.int64)
    for dy in (-1,0,1):
        for dx in (-1,0,1):
            if not (dy or dx):continue
            sy,ty=slice(max(0,-dy),min(rows,rows-dy)),slice(max(0,dy),min(rows,rows+dy))
            sx,tx=slice(max(0,-dx),min(cols,cols-dx)),slice(max(0,dx),min(cols,cols+dx))
            slope=(h[sy,sx]-h[ty,tx])/(spacing*np.hypot(dy,dx))
            take=active[sy,sx]&(slope>best[sy,sx])
            best[sy,sx][take]=slope[take];receiver[sy,sx][take]=ids[ty,tx][take]
    # 1 = target lake, 2 = different supplied water, 3 = survey edge,
    # 4 = unresolved dry terminal. Every selected edge strictly descends.
    result=np.full(h.size,4,dtype=np.uint8)
    result[boundary.ravel()&~water.ravel()]=3
    result[water.ravel()]=2;result[target.ravel()]=1
    flat=receiver.ravel()
    for cell in np.argsort(h.ravel(),kind='stable'):
        if flat[cell]>=0:result[cell]=result[flat[cell]]
    return result.reshape(h.shape),receiver


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('survey',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    m=json.loads((args.survey/'report.json').read_text());n=m['size']
    for name in ('sample.f32','owner.u32'):
        if sha(args.survey/name)!=m['filesSHA256'][name]:raise ValueError('survey checksum mismatch')
    data=np.fromfile(args.survey/'sample.f32',dtype='<f4').reshape(n,n,13)
    owner=np.fromfile(args.survey/'owner.u32',dtype='<u4').reshape(n,n)
    if not np.isfinite(data).all():raise ValueError('nonfinite terrain sample')
    auth,level=data[:,:,1],data[:,:,2];target=owner==m['index'];sea=auth<=m['seaLevelM'];water=(owner!=0)|sea
    if not target.any() or int(target.sum())!=m['targetWetSamples']:raise ValueError('invalid target lake')
    surface=np.where(owner!=0,level,np.where(sea,m['seaLevelM'],auth)).astype(float)
    destination,_=downhill_destinations(surface,target,water,m['spacingM'])
    centre=np.asarray(m['centre']);a1=np.asarray(m['a1']);a2=np.asarray(m['a2']);pitch=m['spacingM'];radius=m['radiusM']
    yy,xx=np.indices((n,n));x=(xx-(n-1)/2)*pitch/radius;y=(yy-(n-1)/2)*pitch/radius
    vector=centre[None,None,:]+x[:,:,None]*a1[None,None,:]+y[:,:,None]*a2[None,None,:]
    area=pitch**2*abs(np.linalg.det(np.stack([centre,a1,a2])))/np.linalg.norm(vector,axis=2)**3
    climate=climate_water(data[:,:,6].astype(float)*70.-30.,data[:,:,5])
    land=~water
    summaries={}
    for number,name in ((1,'sampled-target'),(2,'other-water'),(3,'survey-edge'),(4,'unresolved-dry-terminal')):
        mask=land&(destination==number)
        summaries[name]={'landSamples':int(mask.sum()),'landAreaM2':float(area[mask].sum()),
                         'landRunoffM3PerYear':float((climate['runoff'][mask]*area[mask]).sum())}
    observed_precip=float((climate['precipitation'][target]*area[target]).sum())
    observed_evap=float(((climate['lake_net_evaporation'][target]+climate['precipitation'][target])*area[target]).sum())
    oracle=Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'
    result={'scope':'local sampled D8 routing and climate proxy only; external inflow, filled basins and continuous catchments are unresolved',
        'surveyReportSHA256':sha(args.survey/'report.json'),
        'sourceSHA256':{Path(__file__).name:sha(Path(__file__)),'climate_water.py':sha(oracle/'climate_water.py')},'lakeIndex':m['index'],
        'routes':summaries,'sampledLakePrecipitationM3PerYear':observed_precip,'sampledLakeEvaporationM3PerYear':observed_evap,
        'externalInflowStatus':'unverified','outletStatus':'unverified'}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
