"""Track incomplete sampled water in a provisional parent drainage graph.

This produces an uncertainty mask, never an inferred lake shape or outlet.
Propagation follows only the supplied provisional receiver graph. Unmarked
cells are not certified: another route may be missing from that graph.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def mark_downstream(receiver, sources):
    """Mark sources and every node downstream in an explicit receiver graph."""
    graph=np.asarray(receiver)
    seed=np.asarray(sources)
    if graph.ndim!=1 or graph.dtype.kind!='i' or np.any(graph < -1) or np.any(graph >= graph.size):
        raise ValueError('receiver must be a one-dimensional signed graph with valid indices')
    if seed.ndim!=1 or seed.dtype.kind not in 'iu' or np.any(seed < 0) or np.any(seed >= graph.size):
        raise ValueError('uncertain sources must be valid node indices')
    state=np.zeros(graph.size,dtype=np.uint8)
    for first in seed:
        cell=int(first);path=[]
        while cell>=0 and state[cell]==0:
            state[cell]=1;path.append(cell);cell=int(graph[cell])
        if cell>=0 and state[cell]==1:
            raise ValueError('receiver graph contains a cycle downstream of uncertain water')
        state[path]=2
    return state==2


def load_sources(survey_path,audit_path,parent_dir):
    survey_path,audit_path,parent_dir=Path(survey_path),Path(audit_path),Path(parent_dir)
    survey=json.loads(survey_path.read_text());audit=json.loads(audit_path.read_text())
    manifest_path=parent_dir/'manifest.json';manifest=json.loads(manifest_path.read_text())
    if (audit['surveySHA256']!=digest(survey_path) or audit['parentManifestSHA256']!=digest(manifest_path) or
        survey['worldFingerprint']!=manifest['worldFingerprint'] or audit['worldFingerprint']!=manifest['worldFingerprint']):
        raise ValueError('subcell survey, audit and parent do not match')
    records=survey['results'];summary=audit['summary']
    if (summary['records']!=len(records) or summary['matchingWetPoints']!=len(records) or
        survey['summary']['withoutMatchingWetSample']!=0):
        raise ValueError('subcell survey is incomplete or failed independent audit')
    count=6*manifest['faceSize']**2;cells=set();owners=set()
    for lake in records:
        if lake['index'] in owners or not lake['matchingWetSamples'] or not lake['coarseCells']:
            raise ValueError('invalid or duplicate lake record')
        owners.add(lake['index'])
        for item in lake['coarseCells']:
            cell=item['cell']
            if not isinstance(cell,int) or isinstance(cell,bool) or not 0<=cell<count or item['samples']<=0:
                raise ValueError('invalid sampled lake cell')
            cells.add(cell)
    if len(cells)!=summary['sampledParentCells']:
        raise ValueError('survey and independent cell audit differ')
    return manifest,np.asarray(sorted(cells),dtype=np.int64)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('survey',type=Path);parser.add_argument('audit',type=Path)
    parser.add_argument('parent',type=Path);parser.add_argument('flow',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args()
    manifest,seeds=load_sources(args.survey,args.audit,args.parent)
    summary_path=args.flow/'summary.json';summary=json.loads(summary_path.read_text())
    if summary['inputManifestSHA256']!=digest(args.parent/'manifest.json'):
        raise ValueError('flow graph belongs to a different parent')
    graph_path=args.flow/'receiver.i32'
    if summary['filesSHA256']['receiver.i32']!=digest(graph_path):raise ValueError('corrupt flow graph')
    count=6*manifest['faceSize']**2
    if graph_path.stat().st_size!=count*4:raise ValueError('incorrect graph size')
    graph=np.memmap(graph_path,dtype='<i4',mode='r',shape=(count,))
    affected=mark_downstream(graph,seeds)
    args.output.mkdir(parents=True,exist_ok=False)
    path=args.output/'uncertain.u8';affected.astype(np.uint8).tofile(path)
    source_path=args.output/'source-cells.u8';source_mask=np.zeros(count,dtype=np.uint8);source_mask[seeds]=1;source_mask.tofile(source_path)
    survey=json.loads(args.survey.read_text())
    lake_path=args.output/'source-lakes.json'
    lake_path.write_text(json.dumps({'waterManifestSHA256':survey['waterManifestSHA256'],
        'lakes':[{'index':lake['index'],'key':lake['key'],'levelM':lake['levelM'],'coarseCells':lake['coarseCells']}
                 for lake in survey['results']]},indent=2)+'\n')
    result={'scope':'uncertain influence only along the supplied provisional receiver graph; unmarked cells are not certified',
        'worldFingerprint':manifest['worldFingerprint'],'inputManifestSHA256':digest(args.parent/'manifest.json'),
        'surveySHA256':digest(args.survey),'auditSHA256':digest(args.audit),'flowSummarySHA256':digest(summary_path),
        'sourceSHA256':digest(Path(__file__)),'waterManifestSHA256':survey['waterManifestSHA256'],
        'sourceCells':int(seeds.size),'downstreamAffectedCells':int(affected.sum()),
        'filesSHA256':{'uncertain.u8':digest(path),'source-cells.u8':digest(source_path),'source-lakes.json':digest(lake_path)}}
    (args.output/'report.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result,indent=2))


if __name__=='__main__':main()
