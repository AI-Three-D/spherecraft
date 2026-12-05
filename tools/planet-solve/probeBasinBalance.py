"""Run the same steady-state basin proposal on the five game samples.

Parent-selected outlet positions are approximate and their stages are not
imposed on the finer window. This is not a frozen planet authority.
The candidate states are never exported as actual lakes or river geometry.
"""
import argparse
import hashlib
import json
from pathlib import Path
from shutil import copy2
import sys
from time import monotonic

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from basin_balance import propose_basins
from climate_water import climate_water
from parentInflow import PlanetInflow
from teacher_grid_game import GameGridConfig,load_game_grid


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples',type=Path);p.add_argument('planet',type=Path);p.add_argument('flow',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args();args.output.mkdir(parents=True,exist_ok=False)
    root=Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'
    sources=[Path(__file__),Path(__file__).with_name('parentInflow.py'),Path(__file__).with_name('auditDrySinks.py')]
    sources += [root/x for x in ('basin_balance.py','teacher_grid.py','teacher_grid_game.py','climate_water.py')]
    (args.output/'sources').mkdir()
    for f in sources:copy2(f,args.output/'sources'/f.name)
    parent=PlanetInflow(args.planet,args.flow)
    report={'scope':'steady-state diagnostic only: parent-selected rims with unmatched stages, incomplete parent and no generated water',
            'parentSummarySHA256':sha(args.flow/'summary.json'),'sourceSHA256':{f.name:sha(f) for f in sources},'sites':{}}
    for path in sorted(args.samples.glob('*.f32')):
        start=monotonic();grid,meta=load_game_grid(path,GameGridConfig(runoff_model='climate'))
        data=np.memmap(path,dtype='<f4',mode='r',shape=(*grid.base.shape,13))
        net=climate_water(data[...,6].astype(float)*70-30,data[...,5])['lake_net_evaporation']
        boundary=parent.boundaries(grid,meta)
        inflow,edges=boundary.inflow,boundary.incoming
        result=propose_basins(grid.base,grid.dx,grid.rain,net,water=grid.water,water_level=grid.level,
                              outlets=boundary.outlet_mask&~grid.water,inflow=inflow)
        basins=result['basins'];states={'terminal':0,'overflow':0,'dry':0}
        for b in basins:
            states[b['state']]+=1
            if b['estimatedStageM'] is None:states['dry']+=1
        report['sites'][path.stem]={'sampleSHA256':sha(path),'parentEdges':len(edges),'candidateBasins':len(basins),
            'parentOutletEdges':len(boundary.outgoing),'parentOutletCells':int(boundary.outlet_mask.sum()),
            'outletStageMismatchMaxM':max((abs(x['parentSurfaceM']-x['localSurfaceM']) for x in boundary.outgoing),default=0.),
            'states':states,'waterMaskUnchanged':bool(np.array_equal(result['water_mask'],grid.water)),
            'waterStageUnchanged':bool(np.array_equal(result['water_level'],grid.level,equal_nan=True)),
            'unresolvedFlatBands':sum(b['unresolvedFlatBandCells']>0 for b in basins),'seconds':monotonic()-start}
        np.savez_compressed(args.output/(path.stem+'.npz'),spill=result['spill_surface'].astype('<f4'),
                            component=result['component'].astype('<i4'))
        (args.output/(path.stem+'-basins.json')).write_text(json.dumps(basins,indent=2)+'\n')
        (args.output/'report.json').write_text(json.dumps(report,indent=2)+'\n')
        print(path.stem,json.dumps(report['sites'][path.stem]),flush=True)


if __name__=='__main__':main()
