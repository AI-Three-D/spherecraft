"""Compare a single bounded residual-warp control on existing teacher runs.

This is a non-physical diagnostic, not an accepted teacher. The input runs
use independent fixed-rim drainage, and this pass does not evolve or certify
their new drainage or sediment history.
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
from teacher_grid_game import load_game_grid
from stochastic_flow import StochasticFlow
from general_probe import ridge,shade
from residual_warp import warp_residual


def sha(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def sink_report(grid,height):
    flow=StochasticFlow(grid,0.,0.);flow.height=height.copy();flow.route()
    sinks=grid.active.ravel()&(flow.receiver<0)
    return {'dryTerminalCells':int(sinks.sum()),'dryTerminalM3PerYear':float(flow.discharge[sinks].sum())}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples',type=Path);p.add_argument('targets',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args();args.output.mkdir(parents=True,exist_ok=False)
    parent=json.loads((args.targets/'report.json').read_text())
    sources=[Path(__file__),Path(__file__).with_name('residual_warp.py'),Path(__file__).with_name('world_anchor_inputs.py'),
             Path(__file__).with_name('general_probe.py'),Path(__file__).parents[1]/'teacher_grid.py',Path(__file__).parents[1]/'stochastic_flow.py']
    (args.output/'sources').mkdir()
    for path in sources:copy2(path,args.output/'sources'/path.name)
    report={'scope':'non-physical residual displacement after fixed-rim teacher; not accepted or production',
        'settings':{'amplitudeM':384.,'wavelengthM':1800.},'parentReportSHA256':sha(args.targets/'report.json'),
        'sourceSHA256':{path.name:sha(path) for path in sources},'sites':{}}
    for sample in sorted(args.samples.glob('*.f32')):
        name=sample.stem;grid,meta=load_game_grid(sample);source=args.targets/(name+'.npz')
        if sha(sample)!=parent['sites'][name]['sampleSHA256']:raise ValueError('target source sample changed')
        stored=np.load(source);before=stored['before'].astype(float);eroded=stored['after'].astype(float)
        if not np.allclose(before,grid.base,atol=.0002,rtol=0):raise ValueError('sample and teacher input differ')
        result,details=warp_residual(grid,eroded)
        land=~grid.water
        difference=result.height-eroded
        lowpass=gaussian_filter(result.height-grid.base,2000/grid.dx)
        original_lowpass=gaussian_filter(eroded-grid.base,2000/grid.dx)
        details.update({'sampleSHA256':sha(sample),'targetSHA256':sha(source),
            'wetBedsChanged':int(np.count_nonzero(result.height[grid.water]!=grid.base[grid.water])),
            'lowpassDifferenceP95M':float(np.quantile(np.abs(lowpass[land]),.95)) if land.any() else None,
            'previousLowpassDifferenceP95M':float(np.quantile(np.abs(original_lowpass[land]),.95)) if land.any() else None,
            'netTerrainChangeM3':float(difference[grid.active].sum()*grid.dx**2),
            'previousDryTerminal':sink_report(grid,eroded),'warpedDryTerminal':sink_report(grid,result.height),
            'previousRidges':ridge(eroded,grid.water,grid.dx),'warpedRidges':ridge(result.height,grid.water,grid.dx)})
        report['sites'][name]=details
        np.savez_compressed(args.output/(name+'.npz'),before=grid.base.astype('<f4'),eroded=eroded.astype('<f4'),warped=result.height.astype('<f4'),
                            water_kind=result.water_kind,water_level=result.water_level.astype('<f4'))
        fig,axes=plt.subplots(1,3,figsize=(15,5),constrained_layout=True)
        overlay=np.zeros((*grid.water.shape,4));overlay[grid.water]=[.08,.48,.55,.85]
        for ax,(label,h) in zip(axes,(('Authored input',grid.base),('Existing erosion',eroded),('Residual warp control',result.height))):
            ax.imshow(shade(h,grid.dx),cmap='gray',vmin=0,vmax=1);ax.imshow(overlay);ax.set_title(label);ax.axis('off')
        fig.savefig(args.output/(name+'.png'),dpi=120);plt.close(fig)
        print(name,json.dumps(details),flush=True)
    (args.output/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':main()
