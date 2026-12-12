"""Apply a sampled-order guard to the completed real-DEM prior experiment.

This compares existing game land, the unconstrained proposal and the guarded
proposal. Water remains caller-owned. Results are 64 m sampled diagnostics,
not an approved teacher or a guarantee about continuous terrain.
"""
import argparse
import hashlib
import json
from pathlib import Path
from shutil import copy2
import sys

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np
from scipy.ndimage import gaussian_filter

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from general_probe import shade
from probeResidualWarp import sink_report
from drainage_guard import preserve_drainage
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig,load_game_grid
from topology_guard import preserve_d8_order


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def image(path,heights,water,dx,mode):
    fig,axes=plt.subplots(1,3,figsize=(15,5),constrained_layout=True)
    overlay=np.zeros((*water.shape,4));overlay[water]=[.08,.48,.55,.85]
    for ax,h,title in zip(axes,heights,('Game input','Unconstrained prior',f'{mode} guard')):
        ax.imshow(shade(h,dx),cmap='gray',vmin=0,vmax=1);ax.imshow(overlay);ax.set_title(title);ax.axis('off')
    fig.savefig(path,dpi=130);plt.close(fig)


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples',type=Path);p.add_argument('prior',type=Path);p.add_argument('output',type=Path)
    p.add_argument('--mode',choices=('d8','receiver'),default='d8')
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    prior=json.loads((args.prior/'report.json').read_text());args.output.mkdir(parents=True,exist_ok=False)
    sources=[Path(__file__),Path(__file__).parents[1]/'topology_guard.py',Path(__file__).parents[1]/'drainage_guard.py',Path(__file__).with_name('general_probe.py'),
             Path(__file__).with_name('probeResidualWarp.py'),Path(__file__).parents[1]/'stochastic_flow.py',
             Path(__file__).parents[1]/'teacher_grid_game.py',Path(__file__).parents[1]/'teacher_grid.py',
             Path(__file__).parents[1]/'flow_partition.py']
    report={'scope':'64 m sampled drainage guard; no continuous shore, production water, or erosion-history guarantee','mode':args.mode,
        'minimumDropFraction':.25 if args.mode=='receiver' else None,
        'priorReportSHA256':sha(args.prior/'report.json'),'sourceSHA256':{path.name:sha(path) for path in sources},'sites':{}}
    (args.output/'sources').mkdir()
    for path in sources:copy2(path,args.output/'sources'/path.name)
    for sample in sorted(args.samples.glob('*.f32')):
        name=sample.stem
        if sha(sample)!=prior['gameSites'][name]['sampleSHA256']:raise ValueError('game sample changed')
        grid,meta=load_game_grid(sample,GameGridConfig(max_cut_m=60.,max_fill_m=60.))
        with np.load(args.prior/(name+'-game.npz')) as data:
            if not np.array_equal(data['before'],grid.base.astype('<f4')):raise ValueError('proposal input differs')
            proposed=data['after'].astype(float)
        original32=grid.base.astype('<f4').astype(float)
        original_flow=StochasticFlow(grid,0.,0.);original_flow.height=original32;original_flow.route()
        if args.mode=='d8':guarded=preserve_d8_order(grid,proposed)
        else:guarded=preserve_drainage(grid,proposed,original_flow.receiver.reshape(grid.base.shape),max_change_m=60.,minimum_drop_fraction=.25)
        result=grid.finish(guarded)
        # Compare drainage after the same float32 conversion used by the game.
        guarded32=guarded.astype('<f4').astype(float)
        baseline=sink_report(grid,original32);after=sink_report(grid,guarded32)
        candidate_flow=StochasticFlow(grid,0.,0.);candidate_flow.height=guarded32;candidate_flow.route()
        new_sinks=(candidate_flow.receiver<0)&(original_flow.receiver>=0)&grid.active.ravel()
        if np.any(new_sinks):raise RuntimeError('guarded sample acquired a dry terminal')
        land=~grid.water;delta=guarded-grid.base
        smooth=gaussian_filter(delta,2000./grid.dx,mode='nearest')
        record={'sampleSHA256':sha(sample),'proposalSHA256':sha(args.prior/(name+'-game.npz')),
            'wetBedsChanged':int(np.count_nonzero(result.height[grid.water]!=grid.base[grid.water])),
            'newOceanSamples':int(np.count_nonzero(land&(guarded32<=float(np.float32(meta['seaLevel']))))),
            'meanAbsoluteChangeM':float(np.abs(delta[land]).mean()),'maxAbsoluteChangeM':float(np.abs(delta[land]).max(initial=0)),
            'lowpassDifferenceP95M':float(np.percentile(np.abs(smooth[land]),95)),
            'inputDryTerminals':baseline,'guardedDryTerminals':after,'newDryTerminals':int(np.count_nonzero(new_sinks))}
        if record['newOceanSamples']:raise RuntimeError('guarded sample created ocean')
        report['sites'][name]=record
        np.savez_compressed(args.output/(name+'.npz'),before=original32.astype('<f4'),after=guarded32.astype('<f4'),
                            water_kind=result.water_kind,water_level=result.water_level.astype('<f4'))
        image(args.output/(name+'.png'),(original32,proposed,guarded32),grid.water,grid.dx,args.mode)
        print(name,json.dumps(record),flush=True)
    if not report['sites']:raise ValueError('no game samples')
    if report['sourceSHA256']!={path.name:sha(path) for path in sources}:raise ValueError('source changed during run')
    (args.output/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':main()
