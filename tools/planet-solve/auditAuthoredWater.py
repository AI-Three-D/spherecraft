"""Audit the sampled game lake records; do not infer water between samples."""
import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path

import numpy as np


def numeric_values(value):
    if isinstance(value, dict):
        return [v for k in sorted(value) if k != 'key' for v in numeric_values(value[k])]
    if isinstance(value, list):
        return [v for item in value for v in numeric_values(item)]
    if isinstance(value, (int, float)):
        return [float(value)]
    raise ValueError('unexpected lake record field')


def audit(folder):
    report = json.loads((folder/'report.json').read_text())
    n, s = report['N'], report['S']
    seen = set()
    sampled = set()
    record_level = {}
    record_geometry = {}
    changed_geometry = defaultdict(float)
    changed_levels = defaultdict(float)
    sampled_level = {}
    sampled_spread = defaultdict(float)
    missing_records = set()
    malformed_slots = 0
    multi_lake_cells = 0
    sampled_lake_cells = sampled_ocean_cells = 0
    samples_wet = samples_ocean = 0
    total_samples = 0
    unsigned_metadata = 0
    maximum_radius = 0.
    for block in report['blocks']:
        path = folder / (block['name']+'.f32')
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != block['sha256']:
            raise ValueError(f'corrupt block {block["name"]}')
        metadata_bytes = path.with_suffix('.json').read_bytes()
        if block.get('metadataSHA256'):
            if hashlib.sha256(metadata_bytes).hexdigest() != block['metadataSHA256']:
                raise ValueError(f'corrupt block metadata {block["name"]}')
        else:
            unsigned_metadata += 1
        info = json.loads(metadata_bytes)
        maximum_radius = max(maximum_radius, info['radiusM'])
        bh, bw = block['y1']-block['y0'], block['x1']-block['x0']
        values = np.frombuffer(data, dtype='<f4')
        if values.size != bh*bw*s*s*13:
            raise ValueError('invalid sample count')
        values = values.reshape(bh*bw, s*s, 13)
        if not np.isfinite(values).all():
            raise ValueError('nonfinite input sample')
        keys = {slot: key for slot, key in info['keys']}
        records = {record['key']: record for record in info['records']}
        for key, record in records.items():
            level = float(record['level'])
            geometry = np.asarray(numeric_values(record))
            if not np.isfinite(geometry).all():
                raise ValueError('nonfinite lake record')
            if key in record_geometry:
                if record_geometry[key].shape != geometry.shape:
                    raise ValueError('lake record layout changed')
                changed_geometry[key] = max(changed_geometry[key], float(np.max(np.abs(record_geometry[key] - geometry))))
            else:
                record_geometry[key] = geometry
            if key in record_level:
                changed_levels[key] = max(changed_levels[key], abs(level-record_level[key]))
            else:
                record_level[key] = level
            seen.add(key)
        owner = values[:, :, 4]
        if np.any(owner != np.floor(owner)):
            malformed_slots += int(np.count_nonzero(owner != np.floor(owner)))
        lake = (owner >= 0) & (values[:, :, 3] < 1) & (values[:, :, 1] < values[:, :, 2]) & (values[:, :, 1] > report['seaLevel'])
        ocean = values[:, :, 1] <= report['seaLevel']
        samples_wet += int(lake.sum())
        samples_ocean += int(ocean.sum())
        sampled_lake_cells += int(lake.any(axis=1).sum())
        sampled_ocean_cells += int(ocean.any(axis=1).sum())
        total_samples += lake.size
        for slot in np.unique(owner[lake]).astype(int):
            key = keys.get(slot)
            if key is None:
                raise ValueError('sampled slot is missing a stable key')
            sampled.add(key)
            if key not in records:
                missing_records.add(key)
            levels = values[:, :, 2][lake & (owner == slot)].astype(float)
            if levels.size:
                lo, hi = float(levels.min()), float(levels.max())
                if key in sampled_level:
                    old_lo, old_hi = sampled_level[key]
                    sampled_level[key] = (min(old_lo, lo), max(old_hi, hi))
                else:
                    sampled_level[key] = (lo, hi)
                sampled_spread[key] = sampled_level[key][1]-sampled_level[key][0]
        for row in range(lake.shape[0]):
            if np.unique(owner[row][lake[row]]).size > 1:
                multi_lake_cells += 1
    return {'scope': 'sample coverage audit, not a validated water authority',
            'completedBlocks': len(report['blocks']), 'expectedBlocks': report['expectedBlocks'],
            'unsignedMetadataBlocks': unsigned_metadata,
            'totalSubsamples': total_samples, 'lakeWetSubsamples': samples_wet, 'oceanSubsamples': samples_ocean,
            'coarseCellsWithLakeSamples': sampled_lake_cells, 'coarseCellsWithOceanSamples': sampled_ocean_cells,
            'coarseCellsWithMultipleSampledLakes': multi_lake_cells,
            'uniqueRecordedLakeKeys': len(seen), 'uniqueWetSampledLakeKeys': len(sampled),
            'sampledKeysWithoutActiveRecords': sorted(missing_records), 'malformedSlots': malformed_slots,
            'recordLevelChangesOver4cm': {k: v for k, v in changed_levels.items() if v > .04},
            'recordGeometryChangesOver1e-6': {k: v for k, v in changed_geometry.items() if v > 1e-6},
            'sampleLevelSpreadsOver4cm': {k: v for k, v in sampled_spread.items() if v > .04},
            'maximumSurveyDiameterM': 2*maximum_radius}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    result = audit(args.folder)
    args.output.write_text(json.dumps(result, indent=2)+'\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
