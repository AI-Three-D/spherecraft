"""Find a sampled escape saddle without publishing a lake outlet.

This bounded four-neighbour minimax search stops at the window edge or other
supplied water. It does not infer a downstream receiver, discharge, basin
extent, continuous path or outlet; its saddle changes with the survey domain
and pitch. No ground or water is changed.
"""
import argparse
import heapq
import json
from pathlib import Path

import numpy as np

from parentInflow import sha


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('survey',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    meta=json.loads((args.survey/'report.json').read_text());n=meta['size']
    for name in ('sample.f32','owner.u32'):
        if sha(args.survey/name)!=meta['filesSHA256'][name]:raise ValueError('survey checksum mismatch')
    samples=np.fromfile(args.survey/'sample.f32',dtype='<f4').reshape(n,n,13)
    owner=np.fromfile(args.survey/'owner.u32',dtype='<u4').reshape(n,n)
    if not np.isfinite(samples).all():raise ValueError('nonfinite terrain sample')
    auth,level=samples[:,:,1],samples[:,:,2]
    target=owner==meta['index'];other=(owner!=0)&~target;sea=auth<=meta['seaLevelM']
    if not target.any() or np.any(target&sea) or int(target.sum())!=meta['targetWetSamples']:
        raise ValueError('target lake sample is inconsistent')
    surface=np.where(other,level,np.where(sea,meta['seaLevelM'],auth)).ravel().astype(float)
    stages=float(meta['levelM']);cost=np.full(n*n,np.inf);distance=np.full(n*n,np.iinfo(np.int32).max,dtype=np.int32)
    predecessor=np.full(n*n,-1,dtype=np.int32);heap=[]
    for cell in np.flatnonzero(target):
        cost[cell]=stages;distance[cell]=0;heapq.heappush(heap,(stages,0,int(cell)))
    stop=-1
    while heap:
        height,steps,cell=heapq.heappop(heap)
        if height!=cost[cell] or steps!=distance[cell]:continue
        row,col=divmod(cell,n)
        if not target.ravel()[cell] and (row==0 or col==0 or row==n-1 or col==n-1 or other.ravel()[cell] or sea.ravel()[cell]):
            stop=cell;break
        for dy,dx in ((-1,0),(0,-1),(0,1),(1,0)):
            yy,xx=row+dy,col+dx
            if not (0<=yy<n and 0<=xx<n):continue
            dest=yy*n+xx;new=max(height,surface[dest]);length=steps+1
            if new<cost[dest] or (new==cost[dest] and length<distance[dest]):
                cost[dest]=new;distance[dest]=length;predecessor[dest]=cell;heapq.heappush(heap,(new,length,dest))
    if stop<0:raise ValueError('no sampled path to a boundary or different water')
    path=[];cell=stop
    while cell>=0:
        row,col=divmod(int(cell),n);path.append([int(row),int(col)]);cell=int(predecessor[cell])
    path.reverse();end_row,end_col=path[-1]
    result={'scope':'bounded sampled minimax escape route; not a verified outlet, continuous path, catchment or discharge',
        'surveyReportSHA256':sha(args.survey/'report.json'),'sourceSHA256':sha(Path(__file__)),
        'lakeIndex':meta['index'],'levelM':stages,'sampledSaddleM':float(cost[stop]),
        'heightAboveLakeM':float(cost[stop]-stages),'pathLengthM':float(distance[stop]*meta['spacingM']),
        'terminalKind':'other-lake' if other[end_row,end_col] else 'sea' if sea[end_row,end_col] else 'survey-edge',
        'terminalLakeIndex':int(owner[end_row,end_col]) if other[end_row,end_col] else None,
        'pathRowColumn':path,'outletStatus':'unverified'}
    args.output.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps({key:value for key,value in result.items() if key!='pathRowColumn'},indent=2))


if __name__=='__main__':main()
