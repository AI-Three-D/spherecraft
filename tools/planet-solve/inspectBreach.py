"""Visualise one global terrain proposal over independently sampled game sites.

Bilinear interpolation is diagnostic only; this is not an accepted spherical
LOD, water-boundary or runtime terrain implementation.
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
from scipy.ndimage import gaussian_filter, map_coordinates

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from teacher_grid_game import load_game_grid


def positions(meta, size, dx):
    lat, lon = np.deg2rad([meta['lat'], meta['lon']])
    c = np.array([np.cos(lat)*np.cos(lon), np.sin(lat), np.cos(lat)*np.sin(lon)])
    e = np.array([-np.sin(lon), 0., np.cos(lon)])
    s = np.array([np.sin(lat)*np.cos(lon), -np.cos(lat), np.sin(lat)*np.sin(lon)])
    y, x = np.indices((size, size), dtype=float)
    origin = meta.get('originSouthEastM', [0., 0.])
    x = (x-(size-1)/2)*dx + origin[1]
    y = (y-(size-1)/2)*dx + origin[0]
    d = c + x[...,None]*e/meta['radius'] + y[...,None]*s/meta['radius']
    return d / np.linalg.norm(d, axis=-1, keepdims=True)


def sample_cube(field, dirs):
    ax = np.abs(dirs)
    major = np.argmax(ax, axis=-1)
    face = np.zeros(major.shape, dtype=np.uint8)
    xx, yy = np.empty(major.shape), np.empty(major.shape)
    x,y,z = (dirs[..., i] for i in range(3))
    cases = ((major == 0) & (x > 0), (major == 0) & (x <= 0),
             (major == 1) & (y > 0), (major == 1) & (y <= 0),
             (major == 2) & (z > 0), (major == 2) & (z <= 0))
    coords = ((-z, y, x), (z, y, -x), (x, -z, y), (x, z, -y), (x, y, z), (-x, y, -z))
    out = np.empty(major.shape)
    n = field.shape[1]
    for index, (mask, (a, b, denom)) in enumerate(zip(cases, coords)):
        face[mask] = index
        xx[mask] = ((a[mask]/denom[mask]+1)/2)*n-.5
        yy[mask] = ((b[mask]/denom[mask]+1)/2)*n-.5
        out[mask] = map_coordinates(field[index], [yy[mask], xx[mask]], order=1, mode='nearest')
    return out


def shade(height, dx):
    gy, gx = np.gradient(height, dx)
    return np.clip((-.45*gx + .45*gy + .77)/np.sqrt(gx*gx + gy*gy + 1.), 0, 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('samples', type=Path)
    parser.add_argument('input', type=Path)
    parser.add_argument('proposal', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    meta = json.loads((args.input/'manifest.json').read_text())
    summary = json.loads((args.proposal/'summary.json').read_text())
    digest = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
    if digest(args.input/'manifest.json') != summary['inputManifestSHA256']:
        raise ValueError('proposal and sampled input differ')
    if digest(args.proposal/'height.f64') != summary['filesSHA256']['height.f64']:
        raise ValueError('proposal height checksum mismatch')
    n = meta['faceSize']
    initial = np.fromfile(args.input/'height.f32', dtype='<f4').reshape(6,n,n)
    final = np.fromfile(args.proposal/'height.f64', dtype='<f8').reshape(6,n,n)
    delta = final - initial
    args.output.mkdir(parents=True, exist_ok=False)
    report = {'scope': 'bilinear visual diagnostic; not a runtime mapping or water guarantee',
              'inputManifestSHA256': digest(args.input/'manifest.json'), 'proposalSHA256': digest(args.proposal/'summary.json'),
              'inspectorSHA256': digest(Path(__file__)), 'sites': {}}
    for path in sorted(args.samples.glob('*.f32')):
        grid, site = load_game_grid(path)
        change = sample_cube(delta, positions(site, grid.base.shape[0], grid.dx))
        trial = grid.base + change
        grid.constrain(trial)
        change = trial-grid.base
        low = gaussian_filter(change, 2000/grid.dx)
        land = ~grid.water
        report['sites'][path.stem] = {'sampleSHA256': digest(path),
              'dryLowpassAbsP95M': float(np.quantile(np.abs(low[land]), .95)),
              'dryChangeMinM': float(np.min(change[land])), 'dryChangeMaxM': float(np.max(change[land])),
              'dryChangeMeanM': float(np.mean(change[land])),
              'waterBedsUnchanged': bool(np.array_equal(trial[grid.water], grid.base[grid.water]))}
        fig, axes = plt.subplots(1, 3, figsize=(13, 4.5), constrained_layout=True)
        axes[0].imshow(shade(grid.base, grid.dx), cmap='gray', vmin=0, vmax=1); axes[0].set_title('Starting terrain')
        axes[1].imshow(shade(trial, grid.dx), cmap='gray', vmin=0, vmax=1); axes[1].set_title('Bounded terrain proposal')
        img = axes[2].imshow(change, cmap='coolwarm', vmin=-64, vmax=64); axes[2].set_title('Height change (m)')
        for ax in axes: ax.axis('off')
        fig.colorbar(img, ax=axes[2], shrink=.7)
        fig.savefig(args.output/(path.stem+'.png'), dpi=120)
        plt.close(fig)
    (args.output/'report.json').write_text(json.dumps(report, indent=2)+'\n')
    print(json.dumps(report['sites'], indent=2))


if __name__ == '__main__':
    main()
