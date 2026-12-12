"""Compare a quantized terrain cache with the small example-teacher student.

Each site stores its own coarse anchors. This offline feasibility test does
not include planet-wide baking, streaming, LODs, or continuous shorelines.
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
from scipy.ndimage import map_coordinates

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from drainage_guard import preserve_drainage
from general_probe import shade
from probeResidualWarp import sink_report
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig,load_game_grid


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def encode_decode(height):
    """Quantize 128 m anchors and reconstruct the aligned 64 m grid."""
    anchors=height[::2,::2].astype(float);low=float(anchors.min());span=float(anchors.max()-low)
    if span<=0:encoded=np.zeros(anchors.shape,dtype='<u2')
    else:
        encoded=np.rint((anchors-low)/span*65535).astype('<u2')
    return encoded,decode(encoded,low,span,height.shape),low,span


def decode(encoded,low,span,shape):
    restored=float(low)+encoded.astype(float)*(float(span)/65535)
    yy,xx=np.indices(shape,dtype=float)
    return map_coordinates(restored,(yy/2,xx/2),order=3,mode='nearest',prefilter=True)


def error(reference,candidate,mask):
    difference=np.abs(reference-candidate)[mask]
    ry,rx=np.gradient(reference,64.);cy,cx=np.gradient(candidate,64.)
    return {'maeM':float(difference.mean()),'p95M':float(np.percentile(difference,95)),
            'slopeVectorMae':float(np.hypot(ry-cy,rx-cx)[mask].mean()),'samples':int(mask.sum())}


def image(path,heights,water,held_out):
    fig,axes=plt.subplots(1,3,figsize=(15,5),constrained_layout=True)
    overlay=np.zeros((*water.shape,4));overlay[water]=[.08,.48,.55,.85]
    student='Small student (held out)' if held_out else 'Small student (training site)'
    for ax,h,title in zip(axes,heights,('Example teacher',student,'128 m quantized cache')):
        ax.imshow(shade(h,64.),cmap='gray',vmin=0,vmax=1);ax.imshow(overlay);ax.set_title(title);ax.axis('off')
    fig.savefig(path,dpi=130);plt.close(fig)


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples',type=Path);p.add_argument('teacher',type=Path)
    p.add_argument('student',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args();start=monotonic()
    if args.output.exists():raise FileExistsError(args.output)
    teacher_report=json.loads((args.teacher/'report.json').read_text())
    student_report=json.loads((args.student/'report.json').read_text())
    if student_report['teacherReportSHA256']!=sha(args.teacher/'report.json'):raise ValueError('student has a different teacher')
    sources=[Path(__file__),Path(__file__).parents[1]/'drainage_guard.py',Path(__file__).with_name('general_probe.py'),
             Path(__file__).with_name('probeResidualWarp.py'),Path(__file__).parents[1]/'stochastic_flow.py',
             Path(__file__).parents[1]/'teacher_grid.py',Path(__file__).parents[1]/'teacher_grid_game.py']
    hashes={path.name:sha(path) for path in sources};args.output.mkdir(parents=True,exist_ok=False)
    (args.output/'sources').mkdir()
    for path in sources:copy2(path,args.output/'sources'/path.name)
    report={'scope':'64 m offline sampled cache reconstruction; no world streaming, LOD, physical water or continuous shore',
        'teacherReportSHA256':sha(args.teacher/'report.json'),'studentReportSHA256':sha(args.student/'report.json'),
        'sourceSHA256':hashes,'anchorSpacingM':128,'quantizationBits':16,'sites':{}}
    for path in sorted(args.samples.glob('*.f32')):
        name=path.stem
        if sha(path)!=teacher_report['sites'][name]['sampleSHA256']:raise ValueError('teacher input differs')
        base,meta=load_game_grid(path,GameGridConfig(max_cut_m=60.,max_fill_m=60.))
        with np.load(args.teacher/(name+'.npz')) as file:teacher=file['after'].astype(float);kind=file['water_kind']
        with np.load(args.student/(name+'.npz')) as file:student=file['student'].astype(float)
        if not np.array_equal(kind,base.water_kind):raise ValueError('teacher water differs')
        # The original terrain and its water authority are available at runtime;
        # the full teacher output must not be needed to decode the cache.
        grid=base
        grid.meta=meta
        anchors,reconstruction,offset,span=encode_decode(teacher)
        grid.constrain(reconstruction)
        flow=StochasticFlow(grid,0.,0.);flow.height=base.base.copy();flow.route()
        guarded=preserve_drainage(grid,reconstruction,flow.receiver.reshape(grid.base.shape),max_change_m=60.,minimum_drop_fraction=.25)
        result=grid.finish(guarded);guarded32=guarded.astype('<f4').astype(float)
        new_flow=StochasticFlow(grid,0.,0.);new_flow.height=guarded32;new_flow.route()
        new_sinks=(new_flow.receiver<0)&(flow.receiver>=0)&grid.active.ravel()
        if np.any(new_sinks):raise RuntimeError('cache reconstruction introduced a sampled dry sink')
        land=grid.active;held=name in student_report['heldOutSites']
        record={'heldOutStudentSite':held,'sampleSHA256':sha(path),'teacherSHA256':sha(args.teacher/(name+'.npz')),
            'studentSHA256':sha(args.student/(name+'.npz')),'anchorBytes':int(anchors.nbytes+16),
            'quantizationStepM':float(span/65535),'input':error(teacher,base.base,land),
            'student':error(teacher,student,land),'cache':error(teacher,guarded32,land),
            'inputDryTerminals':sink_report(grid,base.base),'cacheDryTerminals':sink_report(grid,guarded32),
            'newDryTerminals':int(np.count_nonzero(new_sinks)),
            'wetBedsChanged':int(np.count_nonzero(result.height[grid.water]!=grid.base[grid.water])),
            'newOceanSamples':int(np.count_nonzero((~grid.water)&(guarded32<=float(np.float32(meta['seaLevel'])))))}
        if record['wetBedsChanged'] or record['newOceanSamples']:raise RuntimeError('cache changed sampled water')
        report['sites'][name]=record
        np.savez_compressed(args.output/(name+'-cache.npz'),anchors=anchors,offset=np.float64(offset),span=np.float64(span))
        # Verify the compact file and original inputs alone reproduce the result.
        with np.load(args.output/(name+'-cache.npz')) as saved:
            replay=decode(saved['anchors'],saved['offset'],saved['span'],grid.base.shape)
        grid.constrain(replay)
        replay=preserve_drainage(grid,replay,flow.receiver.reshape(grid.base.shape),max_change_m=60.,minimum_drop_fraction=.25)
        if not np.array_equal(replay.astype('<f4'),guarded32.astype('<f4')):raise RuntimeError('saved cache did not replay')
        record['savedCacheReplayExact']=True
        np.savez_compressed(args.output/(name+'.npz'),anchors=anchors,offset=np.float64(offset),span=np.float64(span),
                            teacher=teacher.astype('<f4'),after=guarded32.astype('<f4'),water_kind=kind)
        image(args.output/(name+'.png'),(teacher,student,guarded32),grid.water,held)
        print(name,json.dumps(record),flush=True)
    if not report['sites']:raise ValueError('no game samples')
    if hashes!={path.name:sha(path) for path in sources}:raise ValueError('source changed during run')
    report['elapsedSeconds']=monotonic()-start
    (args.output/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':main()
