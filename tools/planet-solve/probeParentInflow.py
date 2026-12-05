"""Evolve two overlapping windows with one provisional planet inflow snapshot.

This tests a possible wiring, not a production teacher. It does not freeze the
parent's time history, remap river geometry, solve lake outflows, or prevent
coarse/fine rainfall double counting where a coarse cell straddles the border.
"""
import argparse
import hashlib
import json
from pathlib import Path
from shutil import copy2
import sys
from time import monotonic

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from parentInflow import PlanetInflow
from stochastic_flow import StochasticFlow
from teacher_grid_game import GameGridConfig, load_game_grid


def sha(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples', type=Path)
    p.add_argument('planet', type=Path)
    p.add_argument('flow', type=Path)
    p.add_argument('output', type=Path)
    args = p.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    source = [Path(__file__), Path(__file__).with_name('parentInflow.py'), Path(__file__).with_name('auditDrySinks.py')]
    oracle = Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'
    source += [oracle/name for name in ('teacher_grid.py','teacher_grid_game.py','climate_water.py','stochastic_flow.py','flow_partition.py','sediment_flux.py','process_mesh.py')]
    snapshots = args.output/'sources'; snapshots.mkdir()
    for path in source: copy2(path, snapshots/path.name)
    parent = PlanetInflow(args.planet, args.flow)
    report = {'scope':'fixed parent snapshot and independent fixed-rim local solves; not a production teacher',
              'settings':{'years':100000,'stepYears':500,'incision':1.45e-6,'diffusivity':.005,'runoff':'climate'},
              'parentSummarySHA256':sha(args.flow/'summary.json'), 'sourceSHA256':{path.name:sha(path) for path in source},
              'windows':{}}
    for name in ('center','east'):
        start = monotonic()
        path = args.samples/(name+'.f32')
        grid, meta = load_game_grid(path, GameGridConfig(runoff_model='climate'))
        incoming, edges = parent.window(grid, meta)
        grid.inflow[:] = incoming
        solver = StochasticFlow(grid, 1.45e-6, .005)
        for _ in range(200): solver.advance(500.)
        result = grid.finish(solver.height)
        np.savez_compressed(args.output/(name+'.npz'), before=grid.base.astype('<f4'), after=result.height.astype('<f4'),
                            water_kind=result.water_kind, water_level=result.water_level.astype('<f4'), inflow=incoming)
        (args.output/(name+'-inflows.json')).write_text(json.dumps(edges, indent=2)+'\n')
        report['windows'][name] = {'sampleSHA256':sha(path),'incomingEdges':len(edges),
             'incomingM3PerYear':float(incoming.sum()),'changedWaterCells':int(np.count_nonzero(result.water_kind!=grid.water_kind)),
             'changedWetBeds':int(np.count_nonzero(result.height[grid.water]!=grid.base[grid.water])),
             'seconds':monotonic()-start}
        (args.output/'report.json').write_text(json.dumps(report, indent=2)+'\n')
        print(name, json.dumps(report['windows'][name]), flush=True)


if __name__ == '__main__': main()
