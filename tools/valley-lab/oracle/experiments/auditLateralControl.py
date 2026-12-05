"""Independently compare two completed fixed-rim morphology controls."""
import argparse
import hashlib
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from general_probe import ridge
from probeResidualWarp import sink_report
from teacher_grid_game import GameGridConfig,load_game_grid


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples',type=Path);p.add_argument('baseline',type=Path)
    p.add_argument('candidate',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    baseline=json.loads((args.baseline/'report.json').read_text());candidate=json.loads((args.candidate/'report.json').read_text())
    if candidate['baselineReportSHA256']!=sha(args.baseline/'report.json'):raise ValueError('baseline report differs')
    sites={}
    for sample in sorted(args.samples.glob('*.f32')):
        name=sample.stem
        if sha(sample)!=candidate['sites'][name]['sampleSHA256']:raise ValueError('candidate input changed')
        grid,_=load_game_grid(sample,GameGridConfig(max_cut_m=200.,max_fill_m=20.))
        with np.load(args.baseline/(name+'.npz')) as file:before=file['after'].astype(float);kind=file['water_kind']
        with np.load(args.candidate/(name+'.npz')) as file:after=file['after'].astype(float);candidate_kind=file['water_kind']
        if not np.array_equal(kind,candidate_kind) or not np.array_equal(kind,grid.water_kind):raise ValueError('water types differ')
        delta=after-before
        sites[name]={'baselineNPZSHA256':sha(args.baseline/(name+'.npz')),'candidateNPZSHA256':sha(args.candidate/(name+'.npz')),
            'changedFloat32Samples':int(np.count_nonzero(delta)),
            'meanAbsoluteDifferenceM':float(np.abs(delta).mean()),'maxAbsoluteDifferenceM':float(np.abs(delta).max(initial=0)),
            'changedWetBeds':int(np.count_nonzero(delta[grid.water])),
            'baselineDryTerminals':sink_report(grid,before),'candidateDryTerminals':sink_report(grid,after),
            'baselineRidges':ridge(before,grid.water,grid.dx),'candidateRidges':ridge(after,grid.water,grid.dx)}
        print(name,json.dumps(sites[name]),flush=True)
    result={'scope':'64 m local fixed-rim comparison; no continuous shore, parent authority or sediment balance',
        'baselineReportSHA256':sha(args.baseline/'report.json'),'candidateReportSHA256':sha(args.candidate/'report.json'),
        'sourceSHA256':{path.name:sha(path) for path in (Path(__file__),Path(__file__).with_name('general_probe.py'),
            Path(__file__).with_name('probeResidualWarp.py'),Path(__file__).parents[1]/'stochastic_flow.py',
            Path(__file__).parents[1]/'teacher_grid_game.py')},'sites':sites}
    args.output.write_text(json.dumps(result,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':main()
