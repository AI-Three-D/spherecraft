"""Export a coarse experimental teacher delta for independent point sampling."""
import argparse
import hashlib
import json
from pathlib import Path
import numpy as np


def sha(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('sample',type=Path);p.add_argument('teacher',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args();meta=json.loads(args.sample.with_suffix('.json').read_text());data=np.load(args.teacher)
    before=data['before'].astype(float);after=data['after'].astype(float);n=meta['size']
    if before.shape!=(n,n) or after.shape!=(n,n) or not np.isfinite(before).all() or not np.isfinite(after).all():
        raise ValueError('invalid teacher arrays')
    args.output.mkdir(parents=True,exist_ok=False)
    path=args.output/'delta.f32';(after-before).astype('<f4').tofile(path)
    report={'scope':'coarse diagnostic delta; not an approved teacher','sampleSHA256':sha(args.sample),'teacherSHA256':sha(args.teacher),
        'scriptSHA256':sha(Path(__file__)),'deltaSHA256':sha(path),'size':n,'spacingM':meta['spacing'],
        'lat':meta['lat'],'lon':meta['lon'],'radiusM':meta['radius'],'seaLevelM':meta['seaLevel'],
        'originSouthEastM':meta.get('originSouthEastM',[0.,0.])}
    (args.output/'report.json').write_text(json.dumps(report,indent=2)+'\n')


if __name__=='__main__':main()
