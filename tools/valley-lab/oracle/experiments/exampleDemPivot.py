"""One fixed example-based terrain-detail control across five game sites.

Detail is taken from real DEMs, blended on world-anchored tiles and attenuated
by the supplied terrain's slope. A separate path guard prevents new sampled
dry sinks. This is not physical erosion, water generation, or a production
teacher; continuous shorelines and different projections remain unverified.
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
from scipy.ndimage import distance_transform_edt,gaussian_filter

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from drainage_guard import preserve_drainage
from example_detail import spherical_detail
from general_probe import shade
from probeResidualWarp import sink_report
from real_dem_prior import features
from realDemPivot import DEM_NAMES,load_reference
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig,load_game_grid


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def taper(wet,spacing,width):
    if not wet.any():return np.ones(wet.shape)
    d=distance_transform_edt(~wet,sampling=spacing);t=np.clip(d/width,0.,1.)
    return t*t*(3.-2.*t)


def image(path,heights,water,dx):
    fig,axes=plt.subplots(1,3,figsize=(15,5),constrained_layout=True)
    overlay=np.zeros((*water.shape,4));overlay[water]=[.08,.48,.55,.85]
    for ax,h,title in zip(axes,heights,('Game input','Example-based detail','Path-preserving detail')):
        ax.imshow(shade(h,dx),cmap='gray',vmin=0,vmax=1);ax.imshow(overlay);ax.set_title(title);ax.axis('off')
    fig.savefig(path,dpi=130);plt.close(fig)


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('references',type=Path);p.add_argument('samples',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args();start=monotonic()
    if args.output.exists():raise FileExistsError(args.output)
    patches=[]
    for name in DEM_NAMES:
        h,wet=load_reference(args.references/(name+'.npz'));coarse,_=features(h,wet)
        patches.append(np.where(wet,0.,h-coarse)*taper(wet,64.,384.))
    sources=[Path(__file__),Path(__file__).with_name('example_detail.py'),Path(__file__).with_name('realDemPivot.py'),
             Path(__file__).with_name('real_dem_prior.py'),Path(__file__).with_name('general_probe.py'),
             Path(__file__).with_name('probeResidualWarp.py'),Path(__file__).parents[1]/'drainage_guard.py',
             Path(__file__).parents[1]/'teacher_grid_game.py',Path(__file__).parents[1]/'stochastic_flow.py']
    hashes={path.name:sha(path) for path in sources};args.output.mkdir(parents=True,exist_ok=False)
    (args.output/'sources').mkdir()
    for path in sources:copy2(path,args.output/'sources'/path.name)
    report={'scope':'real-DEM example control, sampled path guard; not physical erosion or production',
        'settings':{'referenceSpacingM':16,'workingSpacingM':64,'detailScaleM':256,'tileCells':96,'blendCells':16,
                    'slopeForFullStrength':.35,'waterTaperM':384,'maxChangeM':60,'minimumDropFraction':.25},
        'sourceSHA256':hashes,'referenceSHA256':{name:sha(args.references/(name+'.npz')) for name in DEM_NAMES},'sites':{}}
    for path in sorted(args.samples.glob('*.f32')):
        grid,meta=load_game_grid(path,GameGridConfig(max_cut_m=60.,max_fill_m=60.))
        coarse,_=features(grid.base,grid.water);gy,gx=np.gradient(coarse,grid.dx)
        factor=np.clip(np.hypot(gx,gy)/.35,0.,1.);factor=factor*factor*(3.-2.*factor)
        detail=spherical_detail(grid,meta,patches)*factor*taper(grid.water,grid.dx,384.)
        proposal=grid.base+np.clip(detail,-60.,60.);grid.constrain(proposal)
        before=grid.base.astype('f4').astype(float)
        flow=StochasticFlow(grid,0.,0.);flow.height=before;flow.route()
        guarded=preserve_drainage(grid,proposal,flow.receiver.reshape(grid.base.shape),max_change_m=60.,minimum_drop_fraction=.25)
        result=grid.finish(guarded);after=guarded.astype('f4').astype(float)
        baseline=sink_report(grid,before);unconstrained=sink_report(grid,proposal.astype('f4').astype(float));final=sink_report(grid,after)
        candidate_flow=StochasticFlow(grid,0.,0.);candidate_flow.height=after;candidate_flow.route()
        new_sinks=(candidate_flow.receiver<0)&(flow.receiver>=0)&grid.active.ravel()
        if np.any(new_sinks):raise RuntimeError('example detail created a dry terminal')
        delta=guarded-grid.base;land=~grid.water;lowpass=gaussian_filter(delta,2000./grid.dx,mode='nearest')
        record={'sampleSHA256':sha(path),'worldFingerprint':meta.get('worldFingerprint'),
            'wetBedsChanged':int(np.count_nonzero(result.height[grid.water]!=grid.base[grid.water])),
            'newOceanSamples':int(np.count_nonzero(land&(after<=float(np.float32(meta['seaLevel']))))),
            'meanAbsoluteChangeM':float(np.abs(delta[land]).mean()),'maxAbsoluteChangeM':float(np.abs(delta[land]).max(initial=0)),
            'lowpassDifferenceP95M':float(np.percentile(np.abs(lowpass[land]),95)),
            'inputDryTerminals':baseline,'unconstrainedDryTerminals':unconstrained,'guardedDryTerminals':final,
            'newDryTerminals':int(np.count_nonzero(new_sinks))}
        if record['newOceanSamples'] or record['wetBedsChanged']:raise RuntimeError('example detail changed sampled water')
        report['sites'][path.stem]=record
        np.savez_compressed(args.output/(path.stem+'.npz'),before=before.astype('<f4'),proposal=proposal.astype('<f4'),
                            after=after.astype('<f4'),water_kind=result.water_kind,water_level=result.water_level.astype('<f4'))
        image(args.output/(path.stem+'.png'),(before,proposal,after),grid.water,grid.dx)
        print(path.stem,json.dumps(record),flush=True)
    if not report['sites']:raise ValueError('no game samples')
    if hashes!={path.name:sha(path) for path in sources}:raise ValueError('source changed during run')
    report['elapsedSeconds']=monotonic()-start
    (args.output/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':main()
