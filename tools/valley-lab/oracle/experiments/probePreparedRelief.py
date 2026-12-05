"""One fixed terrain-building input followed by the same erosion on five sites.

This offline control has local fixed boundaries, no lake budget or sediment
history, and changes the teacher's input land. It is not game-integrated or
training-ready.
"""
import argparse
import hashlib
import json
from pathlib import Path
from shutil import copy2
import sys
from time import monotonic

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np
from scipy.ndimage import gaussian_filter

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from teacher_grid import TeacherGrid
from teacher_grid_game import load_game_grid
from stochastic_flow import StochasticFlow
from general_probe import ridge,shade
from probeResidualWarp import sink_report
from residual_warp import prepare_relief


def sha(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples',type=Path);p.add_argument('baseline',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args();args.output.mkdir(parents=True,exist_ok=False)
    parent=json.loads((args.baseline/'report.json').read_text())
    if parent['settings']['mesh']!='stochastic' or parent['settings']['years']!=100000 or parent['settings']['stepYears']!=500:
        raise ValueError('baseline is not the fixed comparison configuration')
    oracle=Path(__file__).parents[1]
    sources=[Path(__file__),Path(__file__).with_name('residual_warp.py'),Path(__file__).with_name('world_anchor_inputs.py'),
             Path(__file__).with_name('general_probe.py'),Path(__file__).with_name('probeResidualWarp.py'),
             oracle/'teacher_grid.py',oracle/'teacher_grid_game.py',oracle/'stochastic_flow.py']
    (args.output/'sources').mkdir()
    for path in sources:copy2(path,args.output/'sources'/path.name)
    report={'scope':'one terrain-building input then fixed-rim erosion; no planet history, sediment, or game integration',
        'settings':{'amplitudeM':384.,'wavelengthM':1800.,'retainedScaleM':1000.,'years':100000,'stepYears':500,
                    'incision':1.45e-6,'diffusivity':.005},
        'baselineReportSHA256':sha(args.baseline/'report.json'),'sourceSHA256':{path.name:sha(path) for path in sources},'sites':{}}
    for sample in sorted(args.samples.glob('*.f32')):
        start=monotonic();name=sample.stem;original,meta=load_game_grid(sample)
        if sha(sample)!=parent['sites'][name]['sampleSHA256']:raise ValueError('sample differs from baseline')
        baseline_path=args.baseline/(name+'.npz');baseline=np.load(baseline_path)
        if not np.allclose(original.base,baseline['before'],atol=.0002,rtol=0):raise ValueError('baseline height differs from input')
        prepared,details=prepare_relief(original)
        floor=np.where(np.isfinite(original.floor),original.floor,np.nan)
        terrain=TeacherGrid(prepared.height,original.dx,water_kind=original.water_kind,water_level=original.level,
            river_receivers=original.river_receivers,lake_receivers=original.lake_receivers,dry_floor=floor,
            runoff=original.rain,inflow=original.inflow,erodibility=original.erodibility,uplift=original.uplift,
            max_cut=original.max_cut,max_fill=original.max_fill,
            lake_owner=original.lake_owner,lake_owner_namespace=original.lake_owner_namespace)
        terrain.meta=meta;process=StochasticFlow(terrain,1.45e-6,.005)
        for _ in range(200):process.advance(500.)
        result=terrain.finish(process.height);prior=baseline['after'].astype(float);land=~original.water
        lowpass=gaussian_filter(result.height-original.base,2000/original.dx)
        prep_lowpass=gaussian_filter(prepared.height-original.base,2000/original.dx)
        details.update({'sampleSHA256':sha(sample),'baselineSHA256':sha(baseline_path),'seconds':monotonic()-start,
            'wetBedsChanged':int(np.count_nonzero(result.height[original.water]!=original.base[original.water])),
            'initialLowpassDifferenceP95M':float(np.quantile(np.abs(prep_lowpass[land]),.95)) if land.any() else None,
            'finalLowpassDifferenceP95M':float(np.quantile(np.abs(lowpass[land]),.95)) if land.any() else None,
            'baselineDryTerminal':sink_report(original,prior),'preparedDryTerminal':sink_report(terrain,result.height),
            'baselineRidges':ridge(prior,original.water,original.dx),'preparedRidges':ridge(result.height,original.water,original.dx)})
        report['sites'][name]=details
        np.savez_compressed(args.output/(name+'.npz'),before=original.base.astype('<f4'),prepared=prepared.height.astype('<f4'),
            baseline=prior.astype('<f4'),after=result.height.astype('<f4'),water_kind=result.water_kind,water_level=result.water_level.astype('<f4'))
        fig,axes=plt.subplots(1,3,figsize=(15,5),constrained_layout=True)
        overlay=np.zeros((*original.water.shape,4));overlay[original.water]=[.08,.48,.55,.85]
        for ax,(label,h) in zip(axes,(('Authored input',original.base),('Existing erosion',prior),('Prepared then eroded',result.height))):
            ax.imshow(shade(h,original.dx),cmap='gray',vmin=0,vmax=1);ax.imshow(overlay);ax.set_title(label);ax.axis('off')
        fig.savefig(args.output/(name+'.png'),dpi=120);plt.close(fig)
        (args.output/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False)+'\n')
        print(name,json.dumps(details),flush=True)


if __name__=='__main__':main()
