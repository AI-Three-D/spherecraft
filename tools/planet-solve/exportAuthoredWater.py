"""Export sampled authored water and complete lake records with stable IDs.

This preserves subcell observations. It never turns unsampled ground into
water or resolves a mixed coarse cell to one waterbody. Lake outlets and the
planet-scale water balance remain separate, unsolved inputs.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

from auditAuthoredWater import audit


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def classify(samples, sea_level):
    """Return dry/lake/ocean kinds using the same game adapter convention."""
    owner, authored, level, relative = (samples[..., i] for i in (4, 1, 2, 3))
    kind = np.zeros(owner.shape, dtype=np.uint8)
    ocean = authored <= sea_level
    lake = (owner >= 0) & (relative < 1.) & (authored < level) & ~ocean
    kind[lake] = 1
    kind[ocean] = 2
    return kind


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--allow-unverified-metadata', action='store_true',
                        help='permit an older survey without per-block metadata hashes')
    args = parser.parse_args()
    check = audit(args.source)
    if (check['completedBlocks'] != check['expectedBlocks'] or check['malformedSlots'] or
            (check['unsignedMetadataBlocks'] and not args.allow_unverified_metadata) or
            check['sampledKeysWithoutActiveRecords'] or check['recordLevelChangesOver4cm'] or
            check['sampleLevelSpreadsOver4cm'] or check['recordGeometryChangesOver1e-6']):
        raise ValueError('authored-water survey did not pass integrity checks')
    report = json.loads((args.source/'report.json').read_text())
    n, s = report['N'], report['S']
    records = {}
    for item in report['blocks']:
        info = json.loads((args.source/(item['name']+'.json')).read_text())
        for record in info['records']:
            records.setdefault(record['key'], record)
    keys = sorted(records)
    indices = {key: index + 1 for index, key in enumerate(keys)}
    shape = (6, n, n, s*s)
    kind = np.zeros(shape, dtype=np.uint8)
    owner = np.zeros(shape, dtype=np.uint32)
    stage = np.full(shape, np.nan, dtype=np.float32)
    for item in report['blocks']:
        info = json.loads((args.source/(item['name']+'.json')).read_text())
        h, w = item['y1']-item['y0'], item['x1']-item['x0']
        data = np.fromfile(args.source/(item['name']+'.f32'), dtype='<f4').reshape(h, w, s*s, 13)
        section = np.s_[item['face'], item['y0']:item['y1'], item['x0']:item['x1'], :]
        actual_kind = classify(data, report['seaLevel'])
        kind[section] = actual_kind
        levels = np.where(actual_kind == 1, data[..., 2], np.where(actual_kind == 2, report['seaLevel'], np.nan))
        stage[section] = levels
        slot_keys = dict(info['keys'])
        out_owner = np.zeros(actual_kind.shape, dtype=np.uint32)
        for slot in np.unique(data[..., 4][actual_kind == 1]).astype(int):
            key = slot_keys[slot]
            out_owner[(data[..., 4] == slot) & (actual_kind == 1)] = indices[key]
        owner[section] = out_owner
    if int((kind == 1).sum()) != check['lakeWetSubsamples'] or int((kind == 2).sum()) != check['oceanSubsamples']:
        raise RuntimeError('exported water count disagrees with the survey audit')
    if np.any((kind == 1) != (owner != 0)):
        raise RuntimeError('a sampled lake is missing its owner')
    args.output.mkdir(parents=True, exist_ok=False)
    kind.tofile(args.output/'kind.u8')
    owner.astype('<u4').tofile(args.output/'lake-index.u32')
    stage.astype('<f4').tofile(args.output/'stage.f32')
    (args.output/'lakes.json').write_text(json.dumps([{'index': indices[key], **records[key]} for key in keys]))
    names = ('kind.u8', 'lake-index.u32', 'stage.f32', 'lakes.json')
    metadata = {'scope': 'sampled game water and lake records; no inferred water or outlet authority',
                'N': n, 'S': s, 'shape': shape, 'radiusM': report['radius'], 'seaLevelM': report['seaLevel'],
                'worldFingerprint': report.get('worldFingerprint'),
                'ownerIndexZero': 'no lake', 'kind': {'land': 0, 'lake': 1, 'ocean': 2},
                'unsampledLakeRecords': check['uniqueRecordedLakeKeys'] - check['uniqueWetSampledLakeKeys'],
                'surveyReportSHA256': sha(args.source/'report.json'),
                'exporterSHA256': sha(Path(__file__)), 'auditorSHA256': sha(Path(__file__).with_name('auditAuthoredWater.py')),
                'filesSHA256': {name: sha(args.output/name) for name in names}, 'audit': check}
    (args.output/'manifest.json').write_text(json.dumps(metadata, indent=2)+'\n')
    print(json.dumps({'shape': shape, 'lakeRecords': len(keys), 'wetSamples': check['lakeWetSubsamples'],
                      'unsampledLakeRecords': metadata['unsampledLakeRecords']}, indent=2))


if __name__ == '__main__':
    main()
