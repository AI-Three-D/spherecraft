"""Exercise bounded hierarchical erosion and fine water guarding together.

This is a short single-site control with a static provisional parent. It does
not certify the parent, full history, cross-face/LOD seams or runtime water.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import numpy as np
from scipy.ndimage import map_coordinates

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from fixed_reach import FixedReachLayout
from hierarchical_tile import HierarchicalTileConfig,HierarchicalTileSolver
from parentInflow import PlanetInflow
from teacher_grid_game import GameGridConfig,load_game_grid
from audit_fine_water import audit


def sha(path):
    with Path(path).open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('sample',type=Path);p.add_argument('planet',type=Path);p.add_argument('flow',type=Path)
    p.add_argument('uncertainty',type=Path);p.add_argument('detail',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    detail=json.loads(args.detail.read_text());samples=detail.get('samples')
    if not samples or detail['patchCount']!=1 or Path(samples['path']).name!=samples['path']:raise ValueError('one fine input patch is required')
    path=args.detail.parent/samples['path'];side=round(detail['patchWidthM']/detail['patchSpacingM'])+1
    if path.stat().st_size!=side*side*7*4 or sha(path)!=samples['sha256']:raise ValueError('fine input checksum mismatch')
    data=np.memmap(path,dtype='<f4',mode='r',shape=(side,side,7))
    before,wet_value,floor,level,rel,owner=(data[:,:,i].astype(float) for i in (0,2,3,4,5,6))
    if not np.isin(wet_value,(0.,1.)).all():raise ValueError('invalid fine water mask')
    wet=wet_value.astype(bool);grid,meta=load_game_grid(args.sample,GameGridConfig(runoff_model='climate',max_cut_m=200.,max_fill_m=20.))
    if detail['worldFingerprint']!=meta.get('worldFingerprint'):raise ValueError('fine inputs and source world differ')
    if meta.get('originSouthEastM',[0,0])!=[0,0]:raise ValueError('control requires the same centered projection')
    planet=PlanetInflow(args.planet,args.flow,uncertainty_folder=args.uncertainty,reject_detected_subcell_inflow=True)
    cfg=HierarchicalTileConfig(years=5000,step_years=500,require_subcell_screening=True)
    complete=[]
    def done(tile,edges):
        complete.append({'tile':list(tile),'incomingEdges':len(edges),
                         'detected':sum(e.get('sampledSubcellInfluence')=='detected' for e in edges),
                         'unassessed':sum(e.get('sampledSubcellInfluence')=='unassessed' for e in edges)})
    solver=HierarchicalTileSolver(grid,FixedReachLayout(32,16,4),planet,cfg,on_complete=done);field=solver.field()
    cs,ce=detail['patches'][0]['centerSE'];axis=(np.arange(side)-(side-1)/2)*detail['patchSpacingM']
    ys=(cs+axis)/grid.dx;xs=(ce+axis)/grid.dx
    sy0=int(np.floor(ys.min()));sy1=int(np.ceil(ys.max()));sx0=int(np.floor(xs.min()));sx1=int(np.ceil(xs.max()))
    yy,xx=np.mgrid[sy0:sy1+1,sx0:sx1+1];coarse=field.evaluate(yy,xx)
    offset=(grid.base.shape[0]-1)//2
    if min(sy0+offset,sx0+offset)<0 or max(sy1+offset,sx1+offset)>=grid.base.shape[0]:raise ValueError('coarse field outside source')
    delta=coarse-grid.base[sy0+offset:sy1+offset+1,sx0+offset:sx1+offset+1]
    fy=np.flatnonzero(np.abs(ys-np.rint(ys))<1e-10);fx=np.flatnonzero(np.abs(xs-np.rint(xs))<1e-10)
    if not len(fy) or not len(fx):raise ValueError('no aligned fine/coarse input samples')
    source=grid.base[np.ix_(np.rint(ys[fy]).astype(int)+offset,np.rint(xs[fx]).astype(int)+offset)]
    input_error=float(np.max(np.abs(before[np.ix_(fy,fx)]-source)))
    if input_error>.0002:raise ValueError('fine and coarse inputs disagree')
    Y,X=np.meshgrid(ys-sy0,xs-sx0,indexing='ij')
    fine_after=before+map_coordinates(delta,[Y,X],order=1,mode='nearest',prefilter=False)
    width=25;lo=side//2-width//2;hi=lo+width;shift=2
    left,li=solver.guard_fine_tile(before,fine_after,wet,floor,detail['patchSpacingM'],(lo,hi,lo,hi))
    right,ri=solver.guard_fine_tile(before,fine_after,wet,floor,detail['patchSpacingM'],(lo,hi,lo+shift,hi+shift))
    shared=float(np.max(np.abs(left[:,shift:]-right[:,:-shift])))
    water,_=audit(before[lo:hi,lo:hi],left,before[lo:hi,lo:hi],level[lo:hi,lo:hi],rel[lo:hi,lo:hi],owner[lo:hi,lo:hi],meta['seaLevel'])
    # Independently solve across the nearest canonical coarse tile junction.
    junction_y=int(np.rint((cs/grid.dx)/32))*32;junction_x=int(np.rint((ce/grid.dx)/32))*32
    seam_y,seam_x=np.mgrid[junction_y-4:junction_y+5,junction_x-4:junction_x+5]
    first=field.evaluate(seam_y,seam_x)
    other_complete=[]
    def other_done(tile,edges):
        other_complete.append({'tile':list(tile),'incomingEdges':len(edges),
                               'detected':sum(e.get('sampledSubcellInfluence')=='detected' for e in edges),
                               'unassessed':sum(e.get('sampledSubcellInfluence')=='unassessed' for e in edges)})
    other=HierarchicalTileSolver(grid,FixedReachLayout(32,16,4),planet,cfg,on_complete=other_done).field()
    second=other.evaluate(seam_y,seam_x)
    seam={'junction':[junction_y,junction_x],'samples':int(first.size),'independentMaxDifferenceM':float(np.max(np.abs(first-second))),
          'secondSolveTiles':other_complete}
    result={'scope':'short bounded hierarchical erosion and sampled fine guard on one same-projection region; parent remains provisional',
        'sampleSHA256':sha(args.sample),'planetManifestSHA256':sha(args.planet/'manifest.json'),
        'flowSummarySHA256':sha(args.flow/'summary.json'),'uncertaintyReportSHA256':sha(args.uncertainty/'report.json'),
        'detailSHA256':sha(args.detail),'fineSamplesSHA256':sha(path),'scriptSHA256':sha(Path(__file__)),
        'parentInflowSHA256':sha(Path(__file__).with_name('parentInflow.py')),
        'sourceSHA256':{name:sha(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'/name) for name in
                        ('teacher_grid.py','stochastic_flow.py','hierarchical_tile.py','fixed_reach.py','fine_water_guard.py')},
        'settings':{'years':cfg.years,'maxCutM':200.,'maxFillM':20.,'subcellScreening':True},
        'coarseTiles':complete,'inputMaxDifferenceM':input_error,'observedCoarseMaxDeltaM':float(np.max(np.abs(delta))),
        'overlapMaxDifferenceM':shared,'leftGuard':li,'rightGuard':ri,'leftWater':water,'coarseSeam':seam}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
