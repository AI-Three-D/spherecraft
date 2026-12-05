"""Prepare measured game land, runoff and observed water on a cube grid.

The finer grid is the survey's set of subcell centres. This is a provisional
input snapshot: unsampled lake geometry and time-varying flows are not solved.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from climate_water import climate_water


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('survey', type=Path)
    p.add_argument('water', type=Path)
    p.add_argument('output', type=Path)
    p.add_argument('--runoff-model', choices=('climate', 'proxy'), default='climate')
    args = p.parse_args()
    r = json.loads((args.survey/'report.json').read_text())
    m = json.loads((args.water/'manifest.json').read_text())
    if m['surveyReportSHA256'] != sha(args.survey/'report.json'):
        raise ValueError('water export belongs to a different survey')
    if m.get('worldFingerprint') != r.get('worldFingerprint'):
        raise ValueError('water export and terrain have different world fingerprints')
    for name, expected in m['filesSHA256'].items():
        if sha(args.water/name) != expected:
            raise ValueError(f'corrupt authored-water file: {name}')
    n, s = r['N'], r['S']
    shape = (6, n, n, s, s)
    height = np.empty(shape, dtype=np.float32)
    runoff = np.empty(shape, dtype=np.float32)
    lake_net = np.empty(shape, dtype=np.float32)
    kind = np.fromfile(args.water/'kind.u8', dtype=np.uint8).reshape(shape)
    stage = np.fromfile(args.water/'stage.f32', dtype='<f4').reshape(shape)
    owner_index = np.fromfile(args.water/'lake-index.u32', dtype='<u4').reshape(shape)
    for item in r['blocks']:
        h, w = item['y1']-item['y0'], item['x1']-item['x0']
        data = np.fromfile(args.survey/(item['name']+'.f32'), dtype='<f4').reshape(h, w, s, s, 13)
        region = np.s_[item['face'], item['y0']:item['y1'], item['x0']:item['x1'], :, :]
        raw, authored, rel, owner, humidity, temperature = (data[..., i].astype(np.float64) for i in (0, 1, 3, 4, 5, 6))
        shore = np.clip((rel - 1.02) / .22, 0., 1.)
        shore = np.where(owner >= 0, 1. - shore**2 * (3. - 2. * shore), 0.)
        land = raw * (1.-shore) + authored*shore
        height[region] = np.where(kind[region] != 0, authored, land)
        climate = climate_water(temperature*70. - 30., humidity)
        lake_net[region] = climate['lake_net_evaporation']
        if args.runoff_model == 'proxy':
            wetness = np.clip((humidity - .23)/.56, 0., 1.)
            runoff[region] = .25 + 1.5 * wetness**2 * (3.-2.*wetness)
        else:
            runoff[region] = climate['runoff']
    if not np.isfinite(height).all() or not np.isfinite(runoff).all() or not np.isfinite(lake_net).all():
        raise ValueError('nonfinite terrain or runoff')
    if not np.isfinite(stage[kind != 0]).all() or np.any(height[kind != 0] > stage[kind != 0]):
        raise ValueError('sampled wet bed is above its stage')
    def grid(values):
        return np.ascontiguousarray(values.transpose(0, 1, 3, 2, 4).reshape(6, n*s, n*s))
    args.output.mkdir(parents=True, exist_ok=False)
    for name, value, dtype in (('height.f32', height, '<f4'), ('runoff.f32', runoff, '<f4'),
                               ('kind.u8', kind, 'u1'), ('stage.f32', stage, '<f4'),
                               ('lake-index.u32', owner_index, '<u4'), ('lake-net-evaporation.f32', lake_net, '<f4')):
        grid(value).astype(dtype).tofile(args.output/name)
    names = ('height.f32', 'runoff.f32', 'kind.u8', 'stage.f32', 'lake-index.u32', 'lake-net-evaporation.f32')
    manifest = {'scope': 'experimental sampled snapshot; not a planet water authority',
                'faceSize': n*s, 'radiusM': r['radius'], 'seaLevelM': r['seaLevel'], 'sourceN': n, 'subsamples': s,
                'worldFingerprint': r.get('worldFingerprint'),
                'runoffModel': args.runoff_model,
                'surveyReportSHA256': sha(args.survey/'report.json'), 'waterManifestSHA256': sha(args.water/'manifest.json'),
                'sourceSHA256': sha(Path(__file__)), 'climateSourceSHA256': sha(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'/'climate_water.py'),
                'filesSHA256': {name: sha(args.output/name) for name in names}}
    (args.output/'manifest.json').write_text(json.dumps(manifest, indent=2)+'\n')
    print(json.dumps({'faceSize': n*s, 'samples': height.size, 'waterSamples': int((kind != 0).sum())}))


if __name__ == '__main__':
    main()
