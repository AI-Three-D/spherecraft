"""Independently recompute canonical tiles with one fingerprinted parent."""
import argparse
import hashlib
import json
from pathlib import Path
from shutil import copy2
import sys
from time import monotonic

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from fixed_reach import FixedReachLayout
from hierarchical_tile import HierarchicalTileConfig, HierarchicalTileSolver
from parentInflow import PlanetInflow
from teacher_grid_game import GameGridConfig, load_game_grid


def sha(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('sample',type=Path);p.add_argument('planet',type=Path);p.add_argument('flow',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    args.output.mkdir(parents=True,exist_ok=False)
    grid,meta=load_game_grid(args.sample,GameGridConfig(runoff_model='climate'))
    parent=PlanetInflow(args.planet,args.flow)
    layout=FixedReachLayout(tile_cells=64,halo_cells=64,blend_cells=16)
    config=HierarchicalTileConfig(years=10000,step_years=500)
    sources=[Path(__file__),Path(__file__).with_name('parentInflow.py'),Path(__file__).with_name('auditDrySinks.py')]
    oracle=Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'
    sources += [oracle/x for x in ('hierarchical_tile.py','fixed_reach.py','stochastic_flow.py','teacher_grid.py',
                                   'teacher_grid_game.py','flow_partition.py','sediment_flux.py','process_mesh.py','climate_water.py')]
    (args.output/'sources').mkdir()
    for file in sources: copy2(file,args.output/'sources'/file.name)
    y,x=np.mgrid[-40:41:4,-40:41:4]
    outputs=[];timings=[];tiles=[]
    for label in ('first','second'):
        complete=[]
        def done(tile,edges):
            complete.append({'tile':tile,'incomingEdges':len(edges),
                             'inflowM3PerYear':sum(e['dischargeM3PerYear'] for e in edges)})
            print(label,'completed',tile,flush=True)
        solver=HierarchicalTileSolver(grid,layout,parent,config,on_complete=done)
        start=monotonic(); outputs.append(solver.field().evaluate(y,x));timings.append(monotonic()-start);tiles.append(complete)
        np.save(args.output/(label+'.npy'),outputs[-1])
    diff=np.abs(outputs[0]-outputs[1])
    centre=(grid.base.shape[0]-1)//2
    wet=grid.water[centre+y,centre+x]
    bed=grid.base[centre+y,centre+x]
    report={'scope':'same source and projection, static parent inflow; 10 kyr diagnostic, not full history or LOD',
            'sampleSHA256':sha(args.sample),'parentSummarySHA256':sha(args.flow/'summary.json'),
            'sourceSHA256':{file.name:sha(file) for file in sources},'worldFingerprint':meta['worldFingerprint'],
            'settings':{'tileCells':64,'haloCells':64,'blendCells':16,'spacingM':grid.dx,'years':config.years,'stepYears':config.step_years},
            'overlapWidthM':5120,'samples':int(diff.size),'maxHeightDifferenceM':float(diff.max()),
            'wetSamples':int(wet.sum()),'maxWetBedDifferenceM':float(np.max(np.abs(outputs[0][wet]-bed[wet]),initial=0)),
            'requestSeconds':timings,'tiles':tiles}
    (args.output/'report.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps(report,indent=2),flush=True)


if __name__ == '__main__': main()
