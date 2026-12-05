"""Screen possible connected inundation at explicit candidate lake stages.

This is a sampled four-neighbour diagnostic, not a dynamic fill solve. It
does not modify terrain or publish water; equal-height cells are conservatively
considered connected. Other water is an opaque boundary and the sample edge
indicates an incomplete domain. Subgrid paths and basin filling remain unknown.
"""
import argparse
import heapq
import json
from pathlib import Path

import numpy as np

from parentInflow import sha


def connectivity_threshold(ground,target,other_water,initial_stage):
    h=np.asarray(ground,dtype=float);target=np.asarray(target,dtype=bool);other=np.asarray(other_water,dtype=bool)
    if h.ndim!=2 or min(h.shape)<3 or target.shape!=h.shape or other.shape!=h.shape or not np.isfinite(h).all() or not np.isfinite(initial_stage) or not target.any() or np.any(target&other) or np.any(h[target]>initial_stage):
        raise ValueError('invalid inundation inputs')
    rows,cols=h.shape;threshold=np.full(h.size,np.inf);heap=[];flat=h.ravel();blocked=other.ravel()
    for cell in np.flatnonzero(target):
        threshold[cell]=initial_stage;heapq.heappush(heap,(initial_stage,int(cell)))
    while heap:
        stage,cell=heapq.heappop(heap)
        if stage!=threshold[cell]:continue
        row,col=divmod(cell,cols)
        for dy,dx in ((-1,0),(0,-1),(0,1),(1,0)):
            yy,xx=row+dy,col+dx
            if not (0<=yy<rows and 0<=xx<cols):continue
            dest=yy*cols+xx
            if blocked[dest]:continue
            new=max(stage,flat[dest])
            if new<threshold[dest]:threshold[dest]=new;heapq.heappush(heap,(new,dest))
    return threshold.reshape(h.shape)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('survey',type=Path);parser.add_argument('output',type=Path)
    parser.add_argument('rise_m',type=float,nargs='+')
    args=parser.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    if not np.isfinite(args.rise_m).all() or any(x<0 for x in args.rise_m):raise ValueError('candidate rises must be finite and nonnegative')
    m=json.loads((args.survey/'report.json').read_text());n=m['size']
    for name in ('sample.f32','owner.u32'):
        if sha(args.survey/name)!=m['filesSHA256'][name]:raise ValueError('survey checksum mismatch')
    data=np.fromfile(args.survey/'sample.f32',dtype='<f4').reshape(n,n,13)
    owner=np.fromfile(args.survey/'owner.u32',dtype='<u4').reshape(n,n)
    if not np.isfinite(data).all():raise ValueError('nonfinite terrain sample')
    ground=data[:,:,1].astype(float);target=owner==m['index'];other=((owner!=0)&~target)|(ground<=m['seaLevelM'])
    if int(target.sum())!=m['targetWetSamples']:raise ValueError('target lake sample is inconsistent')
    threshold=connectivity_threshold(ground,target,other,float(m['levelM']))
    centre=np.asarray(m['centre']);a1=np.asarray(m['a1']);a2=np.asarray(m['a2']);pitch=m['spacingM'];radius=m['radiusM']
    yy,xx=np.indices((n,n));x=(xx-(n-1)/2)*pitch/radius;y=(yy-(n-1)/2)*pitch/radius
    vector=centre[None,None,:]+x[:,:,None]*a1[None,None,:]+y[:,:,None]*a2[None,None,:]
    area=pitch**2*abs(np.linalg.det(np.stack([centre,a1,a2])))/np.linalg.norm(vector,axis=2)**3
    edge=np.zeros((n,n),dtype=bool);edge[[0,-1],:]=True;edge[:,[0,-1]]=True
    outcomes=[]
    for rise in args.rise_m:
        stage=float(m['levelM']+rise);connected=threshold<=stage;wet=connected&(ground<stage)
        additional=wet&~target
        outcomes.append({'stageM':stage,'riseM':rise,'additionalWetSamples':int(additional.sum()),
            'additionalSampledAreaM2':float(area[additional].sum()),
            'connectedSampledVolumeM3':float(((stage-ground[wet])*area[wet]).sum()),
            'touchesSurveyEdge':bool(np.any(connected&edge))})
    result={'scope':'candidate-stage sampled connectivity only; not a fill history, complete footprint, water authority or outlet',
        'surveyReportSHA256':sha(args.survey/'report.json'),'sourceSHA256':sha(Path(__file__)),
        'lakeIndex':m['index'],'outcomes':outcomes}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
