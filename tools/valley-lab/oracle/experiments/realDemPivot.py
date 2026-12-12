"""One fixed, leave-one-landscape-out test of a real-DEM terrain prior.

Real elevations are the teacher; no lake or river is generated. The predictor
is trained on coarse-to-fine DEM pairs and then applied, without site-specific
settings, to existing game land. It is an offline feasibility test, not a
physical erosion simulation or a production model.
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
from scipy.ndimage import distance_transform_edt,gaussian_filter,maximum_filter

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from real_dem_prior import features,fit,rotated_prediction
from general_probe import shade
from probeResidualWarp import sink_report
from teacher_grid_game import GameGridConfig,load_game_grid


DEM_NAMES=('beni','madre','huallaga')
DX=64.
CORRECTION_LIMIT=60.
WATER_TAPER_M=384.


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def load_reference(path):
    with np.load(path) as data:
        h=data['height'].astype(float);wet=data['wet']
    if h.shape!=(513,513) or wet.shape!=h.shape or wet.dtype.kind!='b' or not np.isfinite(h).all():
        raise ValueError('reference must be a finite 513-square DEM with an explicit wet mask')
    # Anti-alias before reducing the 16 m reference to a 64 m grid. Water
    # depths must not be averaged into neighbouring land elevations.
    land=(~wet).astype(float);weight=gaussian_filter(land,1.5,mode='nearest',truncate=3.)
    numerator=gaussian_filter(h*land,1.5,mode='nearest',truncate=3.)
    filtered=np.divide(numerator,weight,out=h.copy(),where=weight>1e-12)
    return filtered[::4,::4],maximum_filter(wet,size=5,mode='nearest')[::4,::4].astype(bool)


def valid_land(wet):
    eligible=(~wet)&(distance_transform_edt(~wet)>8)
    eligible[:16,:]=False;eligible[-16:,:]=False;eligible[:,:16]=False;eligible[:,-16:]=False
    return eligible


def examples(height,wet):
    data=[]
    for turns in range(4):
        h=np.rot90(height,turns);w=np.rot90(wet,turns);coarse,x=features(h,w)
        valid=valid_land(w);data.append((x[valid],(h-coarse)[valid]))
    return data


def metrics(reference,candidate,valid):
    err=np.abs(reference-candidate)[valid]
    ry,rx=np.gradient(reference,DX);cy,cx=np.gradient(candidate,DX)
    return {'maeM':float(err.mean()),'p95M':float(np.percentile(err,95)),
            'slopeVectorMae':float(np.hypot(ry-cy,rx-cx)[valid].mean()),'samples':int(valid.sum())}


def reference_image(path,reference,coarse,predicted,wet):
    fig,axes=plt.subplots(1,3,figsize=(14,4.7),constrained_layout=True)
    overlay=np.zeros((*wet.shape,4));overlay[wet]=[.08,.48,.55,.85]
    for ax,h,title in zip(axes,(reference,coarse,predicted),('Held-out real DEM','Coarse input','Learned reconstruction')):
        ax.imshow(shade(h,DX),cmap='gray',vmin=0,vmax=1);ax.imshow(overlay);ax.set_title(title);ax.axis('off')
    fig.savefig(path,dpi=130);plt.close(fig)


def game_image(path,before,after,wet):
    fig,axes=plt.subplots(1,2,figsize=(10,5),constrained_layout=True)
    overlay=np.zeros((*wet.shape,4));overlay[wet]=[.08,.48,.55,.85]
    for ax,h,title in zip(axes,(before,after),('Game input','Real-DEM detail prior')):
        ax.imshow(shade(h,DX),cmap='gray',vmin=0,vmax=1);ax.imshow(overlay);ax.set_title(title);ax.axis('off')
    fig.savefig(path,dpi=130);plt.close(fig)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('references',type=Path);parser.add_argument('game_samples',type=Path);parser.add_argument('output',type=Path)
    args=parser.parse_args();start=monotonic()
    if args.output.exists():raise FileExistsError(args.output)
    reference={name:load_reference(args.references/(name+'.npz')) for name in DEM_NAMES}
    training={name:examples(*reference[name]) for name in DEM_NAMES}
    source_paths=[Path(__file__),Path(__file__).with_name('real_dem_prior.py'),Path(__file__).with_name('general_probe.py'),
                  Path(__file__).with_name('probeResidualWarp.py'),Path(__file__).parents[1]/'teacher_grid_game.py',
                  Path(__file__).parents[1]/'teacher_grid.py',Path(__file__).parents[1]/'stochastic_flow.py',
                  Path(__file__).parents[1]/'process_mesh.py',Path(__file__).parents[1]/'flow_partition.py']
    hashes={path.name:sha(path) for path in source_paths}
    args.output.mkdir(parents=True,exist_ok=False)
    report={'scope':'real-DEM prior feasibility, not a hydrology solver or production teacher',
        'settings':{'referenceSpacingM':16,'workingSpacingM':DX,'coarseGaussianSigmaM':256,'featureRadiusCells':3,
                    'randomFeatures':96,'ridgePenaltyPerSample':.001,'seed':8217,'rotations':4,
                    'gameCorrectionLimitM':CORRECTION_LIMIT,'waterTaperM':WATER_TAPER_M},
        'referenceSHA256':{name:sha(args.references/(name+'.npz')) for name in DEM_NAMES},
        'sourceSHA256':hashes,'heldOutReferences':{},'gameSites':{}}
    for held in DEM_NAMES:
        model=fit([pair for name in DEM_NAMES if name!=held for pair in training[name]])
        h,wet=reference[held];coarse,_=features(h,wet);valid=valid_land(wet)
        if not valid.any():raise ValueError('held-out reference has no eligible land')
        linear=coarse+np.clip(rotated_prediction(model,h,wet,nonlinear=False),-CORRECTION_LIMIT,CORRECTION_LIMIT)
        nonlinear=coarse+np.clip(rotated_prediction(model,h,wet),-CORRECTION_LIMIT,CORRECTION_LIMIT)
        report['heldOutReferences'][held]={'trainingLandscapes':[name for name in DEM_NAMES if name!=held],
            'trainingSamplesWithRotations':model['samples'],'coarse':metrics(h,coarse,valid),
            'linear':metrics(h,linear,valid),'nonlinear':metrics(h,nonlinear,valid)}
        reference_image(args.output/(held+'-reference.png'),h,coarse,nonlinear,wet)
        print('held-out',held,json.dumps(report['heldOutReferences'][held]),flush=True)
    model=fit([pair for name in DEM_NAMES for pair in training[name]])
    np.savez_compressed(args.output/'model.npz',**{k:v for k,v in model.items() if k!='samples'})
    for path in sorted(args.game_samples.glob('*.f32')):
        grid,meta=load_game_grid(path,GameGridConfig(max_cut_m=CORRECTION_LIMIT,max_fill_m=CORRECTION_LIMIT))
        prediction=np.clip(rotated_prediction(model,grid.base,grid.water),-CORRECTION_LIMIT,CORRECTION_LIMIT)
        if grid.water.any():
            distance=distance_transform_edt(~grid.water,sampling=grid.dx)
            weight=np.clip(distance/WATER_TAPER_M,0.,1.);weight=weight*weight*(3.-2.*weight)
            prediction*=weight
        height=grid.base+prediction;grid.constrain(height);result=grid.finish(height)
        delta=height-grid.base;smoothed=gaussian_filter(delta,2000./grid.dx,mode='nearest')
        land=~grid.water
        report['gameSites'][path.stem]={'sampleSHA256':sha(path),'worldFingerprint':meta.get('worldFingerprint'),
            'wetBedsChanged':int(np.count_nonzero(result.height[grid.water]!=grid.base[grid.water])),
            'waterTypesChanged':int(np.count_nonzero(result.water_kind!=grid.water_kind)),
            'newOceanSamples':int(np.count_nonzero(land&(height.astype('<f4')<=np.float32(meta['seaLevel'])))),
            'meanAbsoluteChangeM':float(np.abs(delta[land]).mean()),'maxAbsoluteChangeM':float(np.abs(delta[land]).max(initial=0)),
            'lowpassDifferenceP95M':float(np.percentile(np.abs(smoothed[land]),95)),
            'inputDryTerminals':sink_report(grid,grid.base),'candidateDryTerminals':sink_report(grid,height)}
        np.savez_compressed(args.output/(path.stem+'-game.npz'),before=grid.base.astype('<f4'),after=height.astype('<f4'),
                            water_kind=result.water_kind,water_level=result.water_level.astype('<f4'))
        game_image(args.output/(path.stem+'-game.png'),grid.base,height,grid.water)
        print('game',path.stem,json.dumps(report['gameSites'][path.stem]),flush=True)
    if not report['gameSites']:raise ValueError('no game samples')
    if hashes!={path.name:sha(path) for path in source_paths}:raise ValueError('source changed during the experiment')
    report['elapsedSeconds']=monotonic()-start
    (args.output/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':main()
