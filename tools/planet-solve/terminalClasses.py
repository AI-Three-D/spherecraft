"""Classify the terminals of a provisional authored-water drainage graph.

A class describes only the supplied static receiver path. It does not
validate the path, infer storage or prove whether a dry basin is natural.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def terminal_classes(receiver, water_kind):
    graph=np.asarray(receiver);kind=np.asarray(water_kind)
    if (graph.ndim!=1 or len(graph)>np.iinfo(np.int32).max or graph.dtype.kind!='i' or kind.shape!=graph.shape or kind.dtype.kind not in 'iu' or
        np.any(graph < -1) or np.any(graph>=len(graph)) or not np.isin(kind,(0,1,2)).all()):
        raise ValueError('invalid receiver graph or water kind')
    if np.any((kind!=0)&(graph>=0)):raise ValueError('authored wet nodes must be terminals')
    if not len(graph):return np.empty(0,dtype=np.uint8)
    # Pointer doubling reaches every root in logarithmic passes; the final
    # root check also catches cycles whose length is a power of two.
    parent=np.arange(len(graph),dtype=np.int32)
    active=graph>=0;parent[active]=graph[active]
    for _ in range((len(graph)-1).bit_length()+1):
        following=parent[parent]
        if np.array_equal(following,parent):break
        parent=following
    else:raise ValueError('receiver graph contains a cycle')
    if np.any(graph[parent]>=0):raise ValueError('receiver graph contains a cycle')
    return kind[parent].astype(np.uint8)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('parent',type=Path);parser.add_argument('flow',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args()
    manifest_path=args.parent/'manifest.json';flow_path=args.flow/'summary.json'
    manifest=json.loads(manifest_path.read_text());flow=json.loads(flow_path.read_text())
    if flow['inputManifestSHA256']!=sha(manifest_path):raise ValueError('parent flow provenance mismatch')
    for directory,name,expected in ((args.parent,'kind.u8',manifest['filesSHA256']['kind.u8']),
                                    (args.flow,'receiver.i32',flow['filesSHA256']['receiver.i32']),
                                    (args.flow,'discharge.f64',flow['filesSHA256']['discharge.f64'])):
        if sha(directory/name)!=expected:raise ValueError('corrupt parent field')
    count=6*manifest['faceSize']**2
    graph=np.fromfile(args.flow/'receiver.i32',dtype='<i4');kind=np.fromfile(args.parent/'kind.u8',dtype='u1')
    discharge=np.fromfile(args.flow/'discharge.f64',dtype='<f8')
    if len(graph)!=count or len(kind)!=count or len(discharge)!=count or not np.isfinite(discharge).all() or np.any(discharge<0):
        raise ValueError('invalid parent field dimensions or discharge')
    classes=terminal_classes(graph,kind)
    terminal=graph<0
    summary={name:{'pathCells':int((classes==value).sum()),'terminalCells':int((terminal&(classes==value)).sum()),
                    'terminalDischargeM3PerYear':float(discharge[terminal&(classes==value)].sum())}
             for value,name in enumerate(('dry-unresolved','lake-unbudgeted','ocean'))}
    args.output.mkdir(parents=True,exist_ok=False)
    field=args.output/'terminal-class.u8';classes.tofile(field)
    report={'scope':'terminal class of each supplied static parent path; not a drainage, lake-budget or outlet certification',
        'parentManifestSHA256':sha(manifest_path),'flowSummarySHA256':sha(flow_path),
        'worldFingerprint':manifest.get('worldFingerprint'),'sourceSHA256':sha(Path(__file__)),
        'filesSHA256':{'terminal-class.u8':sha(field)},'classes':summary}
    (args.output/'report.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report,indent=2))


if __name__=='__main__':main()
