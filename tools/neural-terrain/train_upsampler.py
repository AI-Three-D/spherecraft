"""Fit a residual neural interpolator using only a 64 m height cache."""
import argparse
import json
from pathlib import Path

import numpy as np
from train_detail import HALO, anchors, average, errors, leaky, LEAK, save


def features(quantized, size):
    y, x = np.indices((size, size))
    valid = ((x | y) & 1) == 1
    x, y = x[valid], y[valid]
    swap = (x & 1) == 0
    i, j = x // 2, y // 2
    dx, dy = np.meshgrid(np.arange(-1, 3), np.arange(-1, 3))
    px = i[:, None] + np.where(swap[:, None], dy.ravel(), dx.ravel())
    py = j[:, None] + np.where(swap[:, None], dx.ravel(), dy.ravel())
    pixels = quantized[py.clip(0, len(quantized) - 1), px.clip(0, len(quantized) - 1)]
    scale = np.maximum(2.0, (pixels.max(axis=1) - pixels.min(axis=1)) * 0.10)
    centered = (pixels - pixels[:, 5:6]) / scale[:, None]
    return np.column_stack([centered, (x & y) & 1]).astype(np.float32), scale, valid


def dataset(height):
    encoded, coarse = anchors(height, 2)
    # At anchor positions the bicubic surface gives the exact quantized value.
    x, scale, mask = features(coarse[::2, ::2], len(height))
    error = height[mask] - coarse[mask]
    return x, error / scale, scale, mask, coarse


def optimize(data, targets, width, seed, epochs):
    rng = np.random.default_rng(seed)
    w = rng.normal(0, 0.1, (data.shape[1], width)).astype(np.float32)
    v = np.zeros(width, np.float32)
    p = [w, np.zeros(width, np.float32), v, np.zeros(1, np.float32)]
    m, variance = [np.zeros_like(a) for a in p], [np.zeros_like(a) for a in p]
    step = 0
    for epoch in range(epochs):
        order = rng.permutation(len(data))
        for start in range(0, len(order), 512):
            indices = order[start:start + 512]
            x, y = data[indices], targets[indices]
            h = leaky(x @ p[0] + p[1])
            error = h @ p[2] + p[3][0] - y
            d = error / np.sqrt(error * error + 0.03 ** 2) / len(x)
            dh = (d[:, None] * p[2]) * np.where(h > 0, 1., LEAK).astype(np.float32)
            gradients = [x.T @ dh, dh.sum(axis=0), h.T @ d, np.array([d.sum()])]
            step += 1
            rate = 0.0012 * (0.2 + 0.8 * (1 - epoch / epochs))
            for a, g, mv, vv in zip(p, gradients, m, variance):
                mv *= 0.9
                mv += 0.1 * g
                vv *= 0.999
                vv += 0.001 * g * g
                a -= rate * (mv / (1 - 0.9 ** step)) / (np.sqrt(vv / (1 - 0.999 ** step)) + 1e-8)
    return p


def predict(p, region):
    x, _, scale, mask, coarse = region
    result = coarse.copy()
    result[mask] += (leaky(x @ p[0] + p[1]) @ p[2] + p[3][0]) * scale
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('data', type=Path)
    parser.add_argument('atlas', type=Path)
    parser.add_argument('--epochs', type=int, default=24)
    args = parser.parse_args()
    meta = json.loads((args.data / 'metadata.json').read_text())
    atlas = json.loads(args.atlas.read_text())
    size = meta['size']
    rng = np.random.default_rng(823)
    def load(split, i, kind):
        return np.fromfile(args.data / f'{split}-{i}-{kind}.f32', dtype='<f4').reshape(size, size)
    selection, values, development = [], [], []
    for i in range(len(meta['regions']['train'])):
        h = load('train', i, 'teacher')
        d = dataset(h)
        if i % 5 == 4:
            development.append((h, d))
            continue
        for kind in ('teacher', 'proto'):
            x, y, _, _, _ = d if kind == 'teacher' else dataset(load('train', i, kind))
            s = rng.permutation(len(y))[:(6500 if kind == 'teacher' else 1200)]
            selection.append(x[s])
            values.append(y[s])
    x, y = np.concatenate(selection), np.concatenate(values)
    fits, rows = {}, []
    for width in (8, 16, 32):
        fit = optimize(x, y, width, 674 + width, args.epochs)
        result = average([errors(h, predict(fit, data)) for h, data in development])
        fits[width] = fit
        row = {'width': width, **result}
        rows.append(row)
        print(json.dumps(row), flush=True)
    chosen = min(rows, key=lambda r: r['mae'] + 0.35 * r['slope'])['width']
    model = fits[chosen]
    for row in atlas['holdout']:
        h = load('holdout', row['site'], row['target'])
        row['upsampled64'] = errors(h, predict(model, dataset(h)))
    atlas['upsampler'] = {
        'width': chosen, 'weights': model[0].T.tolist(), 'biases': model[1].tolist(),
        'out': model[2].tolist(), 'outBias': float(model[3][0]), 'development': rows,
    }
    save(args.atlas, atlas)


if __name__ == '__main__':
    main()
