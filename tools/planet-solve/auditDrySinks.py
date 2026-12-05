"""Locate dry runoff terminals without converting them into lakes or rivers."""
import argparse
import hashlib
import json
from pathlib import Path
import numpy as np
from scipy.spatial import cKDTree

YEAR = 31557600.


def dirs(ids, n):
    face, rem = np.divmod(ids, n*n)
    row, col = np.divmod(rem, n)
    x, y = 2*(col+.5)/n-1, 2*(row+.5)/n-1
    d = np.empty((len(ids), 3), dtype=float)
    for f in range(6):
        take = face == f
        if f == 0: d[take] = np.column_stack((np.ones(take.sum()), y[take], -x[take]))
        if f == 1: d[take] = np.column_stack((-np.ones(take.sum()), y[take], x[take]))
        if f == 2: d[take] = np.column_stack((x[take], np.ones(take.sum()), -y[take]))
        if f == 3: d[take] = np.column_stack((x[take], -np.ones(take.sum()), y[take]))
        if f == 4: d[take] = np.column_stack((x[take], y[take], np.ones(take.sum())))
        if f == 5: d[take] = np.column_stack((-x[take], y[take], -np.ones(take.sum())))
    return d/np.linalg.norm(d, axis=1, keepdims=True)


def sha(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input', type=Path)
    parser.add_argument('water', type=Path)
    parser.add_argument('flow', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    m = json.loads((args.input/'manifest.json').read_text())
    r = json.loads((args.flow/'summary.json').read_text())
    if r['inputManifestSHA256'] != sha(args.input/'manifest.json'):
        raise ValueError('snapshot input mismatch')
    for name, expected in r['filesSHA256'].items():
        if sha(args.flow/name) != expected: raise ValueError('corrupt flow snapshot')
    n, R = m['faceSize'], m['radiusM']
    kind = np.fromfile(args.input/'kind.u8', dtype='u1')
    h = np.fromfile(args.flow/'height.f64', dtype='<f8') if (args.flow/'height.f64').exists() else np.fromfile(args.input/'height.f32', dtype='<f4')
    receiver = np.fromfile(args.flow/'receiver.i32', dtype='<i4')
    flow = np.fromfile(args.flow/'discharge.f64', dtype='<f8')
    ids = np.flatnonzero((kind == 0) & (receiver < 0))
    q = flow[ids]
    lakes = json.loads((args.water/'lakes.json').read_text())
    tree = cKDTree(np.array([lake['centre'] for lake in lakes]))
    sink_directions = dirs(ids, n)
    distance, near = tree.query(sink_directions)
    near_m = 2*R*np.arcsin(np.minimum(1., distance/2))
    thresholds = {}
    for cms in (.001, .01, .1, .25, 1., 10.):
        select = q >= cms*YEAR
        thresholds[str(cms)] = {'count': int(select.sum()), 'flowM3PerYear': float(q[select].sum()),
                                 'within1KmOfLakeCentre': int((near_m[select] < 1000).sum())}
    largest = np.argsort(q)[-10:][::-1]
    records = []
    for i in largest:
        d = sink_directions[i]
        records.append({'cell': int(ids[i]), 'latitude': float(np.rad2deg(np.arcsin(d[1]))),
                        'longitude': float(np.rad2deg(np.arctan2(d[2], d[0]))),
                        'heightM': float(h[ids[i]]), 'flowM3s': float(q[i]/YEAR),
                        'nearestLakeCentreM': float(near_m[i]), 'nearestLakeKey': lakes[near[i]]['key'],
                        'nearestLakeStageM': float(lakes[near[i]]['level'])})
    result = {'scope': 'dry terminal diagnosis; proximity to a lake centre is not proof of connectivity',
              'drySinks': len(ids), 'drySinkFlowM3PerYear': float(q.sum()), 'thresholdsM3s': thresholds,
              'largestDrySinks': records, 'sourceSummarySHA256': sha(args.flow/'summary.json'),
              'auditorSHA256': sha(Path(__file__))}
    args.output.write_text(json.dumps(result, indent=2)+'\n')
    print(json.dumps({'drySinks': len(ids), 'thresholdsM3s': thresholds, 'largestDrySinks': records[:3]}, indent=2))


if __name__ == '__main__': main()
