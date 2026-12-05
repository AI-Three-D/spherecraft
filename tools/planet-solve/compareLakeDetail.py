"""Compare independently sampled lake surveys at their shared positions."""
import argparse
import json
from pathlib import Path
import sys

import numpy as np

from parentInflow import sha


def load(directory):
    report=json.loads((directory/'report.json').read_text());n=report['size']
    for name in ('sample.f32','owner.u32'):
        if sha(directory/name)!=report['filesSHA256'][name]:raise ValueError('corrupt survey')
    sample=np.fromfile(directory/'sample.f32',dtype='<f4').reshape(n,n,13)
    owner=np.fromfile(directory/'owner.u32',dtype='<u4').reshape(n,n)
    return report,sample,owner


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('fine',type=Path);parser.add_argument('coarse',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    f,a,ao=load(args.fine);c,b,bo=load(args.coarse)
    for key in ('index','key','levelM','radiusM','worldFingerprint','waterManifestSHA256','centre','a1','a2'):
        if f[key]!=c[key]:raise ValueError('lake surveys have different projections or provenance')
    ratio=c['spacingM']/f['spacingM']
    if not np.isfinite(ratio) or ratio<1 or ratio!=round(ratio) or f['size']%2!=1 or c['size']%2!=1:
        raise ValueError('surveys do not have nested, centred sample grids')
    ratio=int(ratio);fc=(f['size']-1)//2;cc=(c['size']-1)//2
    offsets=np.arange(-min(cc,fc//ratio),min(cc,fc//ratio)+1)
    fi=fc+offsets*ratio;ci=cc+offsets
    av=a[np.ix_(fi,fi)];bv=b[np.ix_(ci,ci)]
    # GPU slot numbers are ephemeral. Stable owner IDs must agree instead.
    channels=[i for i in range(13) if i!=4]
    diff=np.abs(av[:,:,channels].astype(float)-bv[:,:,channels].astype(float))
    if not np.isfinite(diff).all():raise ValueError('nonfinite shared sample')
    mismatches=int(np.count_nonzero(ao[np.ix_(fi,fi)]!=bo[np.ix_(ci,ci)]))
    result={'scope':'independent sampler runs at shared grid points, not proof of continuous shoreline or outlet',
        'fineReportSHA256':sha(args.fine/'report.json'),'coarseReportSHA256':sha(args.coarse/'report.json'),
        'sourceSHA256':sha(Path(__file__)),'sharedSamples':int(len(offsets)**2),
        'maxChannelDifference':float(diff.max(initial=0)),'ownerMismatches':mismatches}
    if result['maxChannelDifference']>.02 or mismatches:raise ValueError('shared lake survey samples disagree')
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
