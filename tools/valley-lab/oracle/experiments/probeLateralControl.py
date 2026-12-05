"""Compare one fixed lateral-incision control across sampled game terrains.

Removed lateral material is measured but not routed as sediment. This is an
offline morphology test, not a production or training-ready teacher.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys
from time import monotonic

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from general_probe import ridge,shade
from lateral_raster import lateral_cut
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig,load_game_grid


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def render(path,baseline,result,water,dx):
    fig,axes=plt.subplots(1,2,figsize=(11,5.5),constrained_layout=True)
    extent=[0,(baseline.shape[1]-1)*dx/1000,(baseline.shape[0]-1)*dx/1000,0]
    overlay=np.zeros((*water.shape,4));overlay[water]=[.08,.48,.55,.85]
    for ax,h,title in zip(axes,(baseline,result),('Without lateral cut','With lateral cut')):
        ax.imshow(shade(h,dx),cmap='gray',vmin=0,vmax=1,extent=extent)
        ax.imshow(overlay,extent=extent);ax.set_title(title);ax.set_xlabel('km');ax.set_ylabel('km')
    fig.savefig(path,dpi=120);plt.close(fig)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('samples',type=Path);parser.add_argument('baseline',type=Path);parser.add_argument('output',type=Path)
    parser.add_argument('--years',type=int,default=100000);parser.add_argument('--step',type=int,default=500)
    args=parser.parse_args()
    if args.years<=0 or args.step<=0 or args.years%args.step:raise ValueError('years must be whole positive steps')
    sources=[Path(__file__),Path(__file__).with_name('general_probe.py'),Path(__file__).parents[1]/'lateral_raster.py',
             Path(__file__).parents[1]/'flow_partition.py',Path(__file__).parents[1]/'stochastic_flow.py',
             Path(__file__).parents[1]/'teacher_grid.py',Path(__file__).parents[1]/'teacher_grid_game.py']
    hashes={str(p.name):sha(p) for p in sources}
    options={'coefficient_per_year':8e-6,'reference_runoff_m_per_year':1.,'minimum_area_m2':80000.,
             'active_depth_m':2.,'max_cut_m':.5}
    base_report=json.loads((args.baseline/'report.json').read_text())
    if (base_report['settings']['years']!=args.years or base_report['settings']['stepYears']!=args.step or
        base_report['settings']['mesh']!='stochastic' or base_report['settings']['forcing']!='native' or
        base_report['settings']['maxCutM']!=200. or base_report['settings']['maxFillM']!=20.):
        raise ValueError('baseline has different process settings')
    args.output.mkdir(parents=True,exist_ok=False)
    result={'scope':'matched offline lateral-incision control; removed sediment is not routed or deposited',
        'settings':{'years':args.years,'stepYears':args.step,'incision':1.45e-6,'diffusivity':.005,
                    'maxCutM':200.,'maxFillM':20.,'lateral':options},'sourceSHA256':hashes,
        'baselineReportSHA256':sha(args.baseline/'report.json'),'sites':{}}
    for path in sorted(args.samples.glob('*.f32')):
        start=monotonic();terrain,meta=load_game_grid(path,GameGridConfig(max_cut_m=200.,max_fill_m=20.))
        with np.load(args.baseline/(path.stem+'.npz')) as file:
            baseline=file['after'].astype(float);before=file['before']
            if not np.array_equal(before,terrain.base.astype('<f4')):raise ValueError('baseline terrain differs')
        flow=StochasticFlow(terrain,1.45e-6,.005);removed=0.
        for _ in range(args.years//args.step):
            flow.advance(args.step);flow.route()
            cut=lateral_cut(terrain,flow.height,flow.receiver.reshape(terrain.base.shape),
                            flow.discharge.reshape(terrain.base.shape),args.step,**options)
            flow.height=cut.height;removed+=float(cut.removed_m3.sum())
        final=terrain.finish(flow.height);flow.route()
        exported=final.height.astype('<f4')
        difference=exported.astype(float)-baseline
        record={'sampleSHA256':sha(path),'seconds':monotonic()-start,'lateralRemovedM3':removed,
            'changedSamples':int(np.count_nonzero(difference)),'meanAbsoluteDifferenceM':float(np.abs(difference).mean()),
            'maximumAbsoluteDifferenceM':float(np.abs(difference).max(initial=0)),
            'dryTerminalSamples':int(np.count_nonzero((flow.receiver.reshape(terrain.base.shape)<0)&terrain.active)),
            'changedWetBeds':int(np.count_nonzero(final.height[terrain.water]!=terrain.base[terrain.water])),
            'ridge':ridge(final.height,terrain.water,terrain.dx)}
        np.savez_compressed(args.output/(path.stem+'.npz'),after=exported,water_kind=final.water_kind)
        render(args.output/(path.stem+'.png'),baseline,final.height,terrain.water,terrain.dx)
        result['sites'][path.stem]=record;print(path.stem,json.dumps(record),flush=True)
    if not result['sites']:raise ValueError('no sampled sites')
    if hashes!={str(p.name):sha(p) for p in sources}:raise ValueError('source changed during run')
    (args.output/'report.json').write_text(json.dumps(result,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':main()
