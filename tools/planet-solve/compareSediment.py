"""Compare one optional sediment process across all fingerprinted game sites.

This uses an incomplete static planet parent and a short history. Its figures
and material budget are diagnostics, not a production or visual-quality gate.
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

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from parentInflow import PlanetInflow
from sediment_flux import SedimentConfig
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig, load_game_grid


def sha(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream,'sha256').hexdigest()


def shade(h,dx):
    gy,gx=np.gradient(h,dx)
    return np.clip((-.45*gx+.45*gy+.77)/np.sqrt(gx*gx+gy*gy+1),0,1)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('samples',type=Path);parser.add_argument('planet',type=Path)
    parser.add_argument('flow',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args();args.output.mkdir(parents=True,exist_ok=False)
    parent=PlanetInflow(args.planet,args.flow)
    root=Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'
    sources=[Path(__file__),Path(__file__).with_name('parentInflow.py'),Path(__file__).with_name('auditDrySinks.py')]
    sources += [root/x for x in ('teacher_grid.py','teacher_grid_game.py','climate_water.py','stochastic_flow.py',
                                  'sediment_flux.py','flow_partition.py','process_mesh.py')]
    (args.output/'sources').mkdir()
    for f in sources:copy2(f,args.output/'sources'/f.name)
    report={'scope':'short local controls, incomplete static parent; no visible water created',
            'settings':{'years':10000,'stepYears':500,'incision':1.45e-6,'diffusivity':.005,
                        'sediment':vars(SedimentConfig()),'runoff':'climate'},
            'parentSummarySHA256':sha(args.flow/'summary.json'),'sourceSHA256':{f.name:sha(f) for f in sources},'sites':{}}
    for path in sorted(args.samples.glob('*.f32')):
        start=monotonic(); grid,meta=load_game_grid(path,GameGridConfig(runoff_model='climate'))
        inflow,edges=parent.window(grid,meta);grid.inflow[:]=inflow
        outputs=[];budgets=[]
        for config in (None,SedimentConfig()):
            process=StochasticFlow(grid,1.45e-6,.005,sediment=config)
            for _ in range(20):process.advance(500.)
            result=grid.finish(process.height);outputs.append(result.height)
            budgets.append({'erodedM3':process.sediment_eroded_m3,'depositedM3':process.sediment_deposited_m3,
                            'exportedM3':process.sediment_exported_m3,'heldM3':float(process.sediment_held.sum())})
        before,after=outputs;difference=after-before
        low=gaussian_filter(after-grid.base,2000/grid.dx);land=~grid.water
        record={'sampleSHA256':sha(path),'incomingEdges':len(edges),'inflowM3PerYear':float(inflow.sum()),
                'waterBedsUnchanged':bool(np.array_equal(after[grid.water],grid.base[grid.water])),
                'waterKindUnchanged':bool(np.array_equal(result.water_kind,grid.water_kind)),
                'lowpassAbsP95M':float(np.quantile(np.abs(low[land]),.95)),
                'sedimentDifferenceMeanAbsM':float(np.mean(np.abs(difference[land]))),
                'sedimentDifferenceMaxAbsM':float(np.max(np.abs(difference[land]))),
                'budget':budgets[1],'seconds':monotonic()-start}
        report['sites'][path.stem]=record
        np.savez_compressed(args.output/(path.stem+'.npz'),before=grid.base.astype('<f4'),
                            noSediment=before.astype('<f4'),sediment=after.astype('<f4'),water_kind=grid.water_kind)
        fig,axes=plt.subplots(1,3,figsize=(12,4),constrained_layout=True)
        for ax,(title,h) in zip(axes,(('Input',grid.base),('No sediment',before),('With sediment',after))):
            ax.imshow(shade(h,grid.dx),cmap='gray',vmin=0,vmax=1);ax.set_title(title);ax.axis('off')
        fig.savefig(args.output/(path.stem+'.png'),dpi=120);plt.close(fig)
        (args.output/'report.json').write_text(json.dumps(report,indent=2)+'\n')
        print(path.stem,json.dumps(record),flush=True)


if __name__=='__main__':main()
