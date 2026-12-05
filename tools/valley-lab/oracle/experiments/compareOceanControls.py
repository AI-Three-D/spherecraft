"""Compare sampled ocean protection across matched offline site controls."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('old_samples',type=Path);parser.add_argument('new_samples',type=Path);parser.add_argument('before',type=Path)
    parser.add_argument('after',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    old=json.loads((args.before/'report.json').read_text());new=json.loads((args.after/'report.json').read_text())
    if old['settings']!=new['settings'] or old['sites'].keys()!=new['sites'].keys():raise ValueError('control settings or sites differ')
    sites={}
    for name in sorted(old['sites']):
        old_sample=args.old_samples/(name+'.f32');sample=args.new_samples/(name+'.f32')
        meta=json.loads(sample.with_suffix('.json').read_text());old_meta=json.loads(old_sample.with_suffix('.json').read_text())
        if sha(old_sample)!=old['sites'][name]['sampleSHA256'] or sha(sample)!=new['sites'][name]['sampleSHA256']:
            raise ValueError('site inputs differ')
        for key in ('size','spacing','lat','lon','radius','seaLevel'):
            if old_meta[key]!=meta[key]:raise ValueError('site geometry differs')
        old_fields=np.fromfile(old_sample,dtype='<f4').reshape(-1,13)
        new_fields=np.fromfile(sample,dtype='<f4').reshape(-1,13)
        fields=[i for i in range(13) if i!=4]
        if (old_fields.shape!=new_fields.shape or not np.array_equal(old_fields[:,fields],new_fields[:,fields]) or
            not np.array_equal(old_fields[:,4]>=0,new_fields[:,4]>=0)):
            raise ValueError('site terrain or process inputs differ')
        with np.load(args.before/(name+'.npz')) as a,np.load(args.after/(name+'.npz')) as b:
            for key in ('before','parent','water_kind','water_level'):
                if not np.array_equal(a[key],b[key],equal_nan=True):raise ValueError('control input or water differs')
            delta=np.abs(a['after'].astype(float)-b['after'].astype(float));dry=b['water_kind']==0
            sea=float(np.float32(meta['seaLevel']))
            added=int(np.count_nonzero(dry&(b['before']>sea)&(b['after']<=sea)))
            sites[name]={'changedOutputSamples':int(np.count_nonzero(delta)),
                'maxOutputDifferenceM':float(delta.max(initial=0)), 'newOceanSamples':added}
            if added:raise ValueError('guarded control creates sampled ocean')
    result={'scope':'matched offline 64 m sampled controls only; no continuous shoreline, parent or outlet verification',
        'oldReportSHA256':sha(args.before/'report.json'),'newReportSHA256':sha(args.after/'report.json'),
        'sourceSHA256':sha(Path(__file__)),'sites':sites}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
