"""Preliminary sampled lake budgets, never an outlet or water-surface solve.

Land discharge is the supplied static graph; all lakes terminate it. Surface
area is estimated only at the sampled subcell centres, so missed lakes and
catchments behind dry pits remain unknown. Positive balance only identifies a
possible need for an outlet; it does not create one.
"""
import argparse
import hashlib
import json
from pathlib import Path
import numpy as np


def sha(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('input', type=Path)
    p.add_argument('water', type=Path)
    p.add_argument('flow', type=Path)
    p.add_argument('output', type=Path)
    args = p.parse_args()
    m = json.loads((args.input/'manifest.json').read_text())
    w = json.loads((args.water/'manifest.json').read_text())
    f = json.loads((args.flow/'summary.json').read_text())
    if f['inputManifestSHA256'] != sha(args.input/'manifest.json') or m['waterManifestSHA256'] != sha(args.water/'manifest.json'):
        raise ValueError('lake budget inputs have different provenance')
    for folder, manifest in ((args.input, m), (args.water, w), (args.flow, f)):
        for name, expected in manifest['filesSHA256'].items():
            if sha(folder/name) != expected: raise ValueError(f'corrupt file {name}')
    lakes = json.loads((args.water/'lakes.json').read_text())
    n, R = m['faceSize'], m['radiusM']
    shape = (6,n,n)
    kind = np.fromfile(args.input/'kind.u8', dtype='u1').reshape(shape)
    owner = np.fromfile(args.input/'lake-index.u32', dtype='<u4').reshape(shape)
    evaporation = np.fromfile(args.input/'lake-net-evaporation.f32', dtype='<f4').reshape(shape)
    q = np.fromfile(args.flow/'discharge.f64', dtype='<f8').reshape(shape)
    axis = 2*(np.arange(n)+.5)/n-1
    weights = (1+axis[:,None]**2+axis[None,:]**2)**-1.5
    area = weights * (4*np.pi*R*R/(6*weights.sum()))
    wet = kind == 1
    if np.any((owner != 0) != wet): raise ValueError('wet mask and lake ownership disagree')
    face, row, col = np.nonzero(wet)
    ids = owner[wet].astype(np.int64)
    count = len(lakes)+1
    cells = np.bincount(ids, minlength=count)
    lake_area = np.bincount(ids, weights=area[row,col], minlength=count)
    land_inflow = np.bincount(ids, weights=q[wet], minlength=count)
    net_evap = np.bincount(ids, weights=evaporation[wet]*area[row,col], minlength=count)
    out = []
    for lake in lakes:
        i = lake['index']
        balance = land_inflow[i]-net_evap[i] if cells[i] else None
        out.append({'index': i, 'key': lake['key'], 'sampledWetCells': int(cells[i]),
                    'sampledAreaKm2': float(lake_area[i]/1e6),
                    'landInflowM3PerYear': float(land_inflow[i]) if cells[i] else None,
                    'netEvaporationM3PerYear': float(net_evap[i]) if cells[i] else None,
                    'balanceM3PerYear': float(balance) if balance is not None else None})
    observed = [x for x in out if x['balanceM3PerYear'] is not None]
    report = {'scope':'partial sampled water budgets; not verified levels, storage, outlets, or complete catchments',
              'lakeRecords':len(lakes), 'unsampledWetRecords':len(lakes)-len(observed),
              'sampledPositiveBalance':sum(x['balanceM3PerYear']>0 for x in observed),
              'sampledNonPositiveBalance':sum(x['balanceM3PerYear']<=0 for x in observed),
              'sampledLakeAreaKm2':float(lake_area.sum()/1e6), 'records':out,
              'inputManifestSHA256':sha(args.input/'manifest.json'), 'flowSummarySHA256':sha(args.flow/'summary.json'),
              'auditorSHA256':sha(Path(__file__))}
    args.output.write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({k:v for k,v in report.items() if k not in ('records',)},indent=2))


if __name__ == '__main__': main()
