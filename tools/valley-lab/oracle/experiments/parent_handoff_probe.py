"""Check same-snapshot discharge and water on overlapping game windows."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
from time import monotonic

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from partition_teacher import make_child
from stochastic_flow import StochasticFlow
from teacher_grid_game import load_game_grid


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sample', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    start = monotonic()
    parent, meta = load_game_grid(args.sample)
    if parent.base.shape != (257, 257) or parent.dx != 64.:
        raise ValueError('this control expects the existing 257 by 257, 64 m game sample')
    process = StochasticFlow(parent, 0., 0.)
    process.route()
    graph = process.receiver.reshape(parent.base.shape).copy()
    q_parent = process.discharge.reshape(parent.base.shape).copy()
    rectangles = {'a': (48, 208, 32, 192), 'b': (48, 208, 64, 224)}
    results = {}
    arrays = {}
    for name, bounds in rectangles.items():
        y0, y1, x0, x1 = bounds
        child, handoff = make_child(parent, graph, bounds)
        flow = StochasticFlow(child, 0., 0., flow_receivers=handoff.receivers)
        flow.route()
        actual = flow.discharge.reshape(child.base.shape)
        expected = q_parent[y0:y1, x0:x1]
        delta = np.abs(expected - actual)
        arrays[name] = actual
        results[name] = {'bounds': bounds, 'widthM': (x1-x0-1)*parent.dx,
                         'enteringEdges': len(handoff.incoming_edges),
                         'parentFlowM3PerYear': float(handoff.parent_inflow.sum()),
                         'maxDischargeDifferenceM3PerYear': float(delta.max()),
                         'wetSamples': int(child.water.sum()),
                         'wetMaskIdentical': bool(np.array_equal(child.water, parent.water[y0:y1, x0:x1])),
                         'stageIdentical': bool(np.array_equal(child.level, parent.level[y0:y1, x0:x1], equal_nan=True))}
    overlap_a, overlap_b = arrays['a'][:, 32:], arrays['b'][:, :128]
    report = {'scope': 'same-grid initial graph only; no evolving parent or planet-to-window projection',
              'sampleSHA256': sha(args.sample), 'site': meta['id'], 'overlapWidthM': 127*parent.dx,
              'sharedMaxDifferenceM3PerYear': float(np.max(np.abs(overlap_a-overlap_b))),
              'windows': results, 'seconds': monotonic()-start}
    (args.output/'report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
