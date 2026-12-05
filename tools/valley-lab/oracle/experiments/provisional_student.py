"""Fit a small fixed-reach residual filter to provisional teacher outputs.

This is a diagnostic, not a deployable model: the targets have local rims and
lack parent drainage. Twelve patches from three sites train the filter; two
entirely separate sites are held out. All smoothing has a bounded reach.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np
from scipy.ndimage import gaussian_filter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from convergence import evaluate
from teacher_grid_game import load_game_grid

TRAIN = ('alpine', 'coast', 'plateau')
TEST = ('lakes', 'lowland')
PATCHES = ((32, 32), (32, 160), (160, 32), (160, 160))
PATCH_SIZE = 64


def digest(path):
    return hashlib.file_digest(path.open('rb'), 'sha256').hexdigest()


def features(grid):
    """Translation-invariant local features, with at most 1,152 m reach."""
    h, dx = grid.base, grid.dx
    result = [np.ones_like(h), grid.rain, grid.erodibility, grid.uplift * 1e4]
    for sigma in (1., 2., 4.):
        smooth = gaussian_filter(h, sigma, mode='nearest', truncate=4.)
        gy, gx = np.gradient(smooth, dx)
        yy, _ = np.gradient(gy, dx)
        _, xx = np.gradient(gx, dx)
        slope = np.hypot(gx, gy)
        curvature = (xx + yy) * dx
        result.extend((h - smooth, slope, slope * slope, curvature,
                       slope * grid.rain, slope * grid.erodibility))
    return np.stack(result, axis=-1)


def constrain(grid, h):
    h = h.copy()
    grid.constrain(h)
    return h


def patch_slices(y, x):
    return np.s_[y:y + PATCH_SIZE, x:x + PATCH_SIZE]


def errors(grid, expected, predicted, section):
    mask = grid.active[section]
    if not mask.any():
        return None
    diff = np.abs(expected[section][mask] - predicted[section][mask])
    return {'maeM': float(diff.mean()), 'p95M': float(np.percentile(diff, 95)),
            'samples': int(mask.sum())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('samples', type=Path)
    parser.add_argument('targets', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    data = {}
    for site in TRAIN + TEST:
        sample = args.samples / (site + '.f32')
        target = args.targets / (site + '.npz')
        grid, meta = load_game_grid(sample)
        stored = np.load(target)
        if grid.base.shape != (257, 257) or grid.dx != 64.:
            raise ValueError('this experiment requires the frozen 257 by 257, 64 m inputs')
        if not np.allclose(grid.base, stored['before'], atol=1e-4, rtol=0):
            raise ValueError('teacher target does not match sampled input')
        raw = np.memmap(sample, dtype='<f4', mode='r', shape=(257, 257, 13))
        data[site] = (grid, features(grid), stored['after'].astype(float),
                      constrain(grid, raw[:, :, 1].astype(float)), digest(sample), digest(target))

    inputs, residuals = [], []
    for site in TRAIN:
        grid, f, target, *_ = data[site]
        for y, x in PATCHES:
            s = patch_slices(y, x)
            land = grid.active[s]
            inputs.append(f[s][land])
            residuals.append((target - grid.base)[s][land])
    X, y = np.concatenate(inputs), np.concatenate(residuals)
    # Feature scaling comes only from training samples; no window-specific stats.
    scale = X.std(axis=0)
    scale[scale < 1e-10] = 1.
    scaled = X / scale
    ridge = .01 * len(y)
    penalty = np.eye(X.shape[1]) * ridge
    penalty[0, 0] = 0.
    coeff = np.linalg.solve(scaled.T @ scaled + penalty, scaled.T @ y) / scale
    report = {'scope': 'diagnostic only: local-rim targets, no parent drainage; not deployable',
              'teacherReportSHA256': digest(args.targets / 'report.json'),
              'experimentSHA256': digest(Path(__file__)), 'trainingSites': TRAIN, 'heldOutSites': TEST,
              'patchesPerSite': PATCHES, 'patchWidthM': PATCH_SIZE * 64,
              'featureReachM': 1152, 'ridgePenaltyPerTrainingSample': .01,
              'coefficients': coeff.tolist(), 'trainSamples': len(y), 'sites': {}}
    for site in TRAIN + TEST:
        grid, f, target, runev, samplehash, targethash = data[site]
        predicted = constrain(grid, grid.base + f @ coeff)
        whole = np.s_[:, :]
        records = {}
        for label, candidate in (('input', grid.base), ('runevision', runev), ('student', predicted)):
            records[label] = {'fullSite': errors(grid, target, candidate, whole),
                              'patches': [errors(grid, target, candidate, patch_slices(*p)) for p in PATCHES]}
            # Existing drainage metrics are full-site, not computed independently
            # at every patch rim. These are diagnostics, not a selection gate.
            comparison = evaluate(grid, grid, target, candidate, width=4096)
            records[label]['centreDrainageF1'] = comparison['incisedChannelF1']
        report['sites'][site] = {'sampleSHA256': samplehash, 'targetSHA256': targethash,
                                 'heldOut': site in TEST, 'metrics': records}
        if site in TEST:
            fig, axes = plt.subplots(1, 3, figsize=(13, 4), constrained_layout=True)
            for ax, (name, h) in zip(axes, (('Teacher', target), ('Student', predicted), ('RuneVision', runev))):
                gy, gx = np.gradient(h, grid.dx)
                shade = (-.45*gx + .45*gy + .77) / np.sqrt(gx*gx + gy*gy + 1.)
                ax.imshow(shade, cmap='gray', vmin=0, vmax=1)
                ax.set_title(name)
                ax.axis('off')
            fig.savefig(args.output / (site + '.png'), dpi=120)
            plt.close(fig)
        np.savez_compressed(args.output / (site + '.npz'), student=predicted.astype('<f4'))
    (args.output / 'report.json').write_text(json.dumps(report, indent=2, allow_nan=False) + '\n')
    print(json.dumps({s: report['sites'][s]['metrics'] for s in TEST}, indent=2))


if __name__ == '__main__':
    main()
