"""Train the shared regional height codec. Requires NumPy. See the lab README."""
import argparse
import base64
import json
from pathlib import Path

import numpy as np

STRIDE = 4
BLOCK = 2 * STRIDE
UNIT_M = 16
HALO = 16
BUDGET = 14 * 1024
LEAK = 0.1


def cubic(field, locations, stride, axis):
    i, t = locations // stride, (locations % stride) / stride
    def tap(offset):
        return field.take((i + offset).clip(0, field.shape[axis] - 1), axis=axis)
    a, b, c, d = (tap(offset) for offset in (-1, 0, 1, 2))
    if axis == 0:
        t = t[:, None]
    return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)))


def anchors(height, stride):
    plain = height[::stride, ::stride]
    origin = float(np.floor(plain.min()))
    step = max(0.125, float(np.ceil((plain.max() - origin) * 8 / 65535) / 8))
    quantized = np.rint((plain - origin) / step).astype('<u2')
    axis = np.arange(len(height))
    coarse = cubic(cubic(quantized.astype(np.float64) * step + origin, axis, stride, 1), axis, stride, 0)
    return {'origin': origin, 'step': step, 'data': binary(quantized)}, coarse.astype(np.float32)


def binary(array):
    return base64.b64encode(array.tobytes()).decode('ascii')


def residual_blocks(height, coarse):
    side = (len(height) + STRIDE - 1) // STRIDE + 1
    index = ((np.arange(side)[:, None] - 1) * STRIDE + np.arange(BLOCK)[None, :]).clip(0, len(height) - 1)
    y = index[:, None, :, None]
    x = index[None, :, None, :]
    return ((height - coarse)[y, x] / UNIT_M).reshape(-1, BLOCK * BLOCK)


def blend_blocks(blocks, size):
    side = (size + STRIDE - 1) // STRIDE + 1
    blocks = blocks.reshape(side, side, BLOCK, BLOCK)
    idx, local = np.divmod(np.arange(size), STRIDE)
    t = local / STRIDE
    t = t * t * (3 - 2 * t)
    a = blocks[idx[:, None], idx[None, :], local[:, None] + STRIDE, local[None, :] + STRIDE]
    b = blocks[idx[:, None], idx[None, :] + 1, local[:, None] + STRIDE, local[None, :]]
    c = blocks[idx[:, None] + 1, idx[None, :], local[:, None], local[None, :] + STRIDE]
    d = blocks[idx[:, None] + 1, idx[None, :] + 1, local[:, None], local[None, :]]
    return ((a + t[None, :] * (b - a)) * (1 - t[:, None]) + (c + t[None, :] * (d - c)) * t[:, None]) * UNIT_M


def leaky(x):
    return np.maximum(x, x * LEAK)


def initial_network(mean, basis, width, rng):
    rank = basis.shape[1]
    dims = [len(mean), width, rank, width, len(mean)]
    p = [rng.normal(0, 0.018, (a, b)).astype(np.float32) for a, b in zip(dims[:-1], dims[1:])]
    b = [np.zeros(n, np.float32) for n in dims[1:]]
    # The paired units initially implement the linear PCA bottleneck. Extra
    # units and the small random components let Adam learn deviations from it.
    p[0][:, :rank], p[0][:, rank:2 * rank] = basis, -basis
    b[0][:rank], b[0][rank:2 * rank] = -mean @ basis, mean @ basis
    ident = np.eye(rank, dtype=np.float32)
    p[1][:rank], p[1][rank:2 * rank] = ident / (1 + LEAK), -ident / (1 + LEAK)
    p[2][:, :rank], p[2][:, rank:2 * rank] = ident, -ident
    p[3][:rank], p[3][rank:2 * rank] = basis.T / (1 + LEAK), -basis.T / (1 + LEAK)
    b[3][:] = mean
    return p, b


def train(data, mean, basis, width, epochs, rng):
    p, biases = initial_network(mean, basis, width, rng)
    params = p + biases
    m, v = [np.zeros_like(x) for x in params], [np.zeros_like(x) for x in params]
    tick = 0
    for epoch in range(epochs):
        order = rng.permutation(len(data))
        rate = 0.002 * (0.25 + 0.75 * (1 - epoch / epochs) ** 1.5)
        for start in range(0, len(order), 768):
            x = data[order[start:start + 768]]
            h = leaky(x @ p[0] + biases[0])
            z = h @ p[1] + biases[1]
            q = leaky(z @ p[2] + biases[2])
            output = q @ p[3] + biases[3]
            error = output - x
            delta = error / np.sqrt(error * error + 0.015 ** 2)
            # Add a slope penalty across both directions. A residual that
            # fits individual heights can still introduce a ridge at a bank.
            df = delta.reshape(-1, BLOCK, BLOCK)
            err = error.reshape(-1, BLOCK, BLOCK)
            for axis in (1, 2):
                d = np.diff(err, axis=axis)
                grad = 0.35 * d / np.sqrt(d * d + 0.015 ** 2)
                if axis == 1:
                    df[:, 1:, :] += grad
                    df[:, :-1, :] -= grad
                else:
                    df[:, :, 1:] += grad
                    df[:, :, :-1] -= grad
            delta /= delta.size
            dq = (delta @ p[3].T) * np.where(q >= 0, 1., LEAK).astype(np.float32)
            dz = dq @ p[2].T
            dh = (dz @ p[1].T) * np.where(h >= 0, 1., LEAK).astype(np.float32)
            grads = [x.T @ dh, h.T @ dz, z.T @ dq, q.T @ delta, dh.sum(0), dz.sum(0), dq.sum(0), delta.sum(0)]
            tick += 1
            for val, mv, vv, g in zip(params, m, v, grads):
                mv *= 0.9
                mv += 0.1 * g
                vv *= 0.999
                vv += 0.001 * g * g
                val -= rate * (mv / (1 - 0.9 ** tick)) / (np.sqrt(vv / (1 - 0.999 ** tick)) + 1e-8)
    return p, biases


def codec(data, mean, basis, width, epochs, rng):
    rank = basis.shape[1]
    if width:
        w, b = train(data, mean, basis, width, epochs, rng)
        encode = lambda x: leaky(x @ w[0] + b[0]) @ w[1] + b[1]
        decode = lambda z: leaky(z @ w[2] + b[2]) @ w[3] + b[3]
        weights = {'hidden': w[2].T.tolist(), 'hiddenBias': b[2].tolist(),
                   'out': w[3].T.tolist(), 'outBias': b[3].tolist()}
    else:
        encode = lambda x: (x - mean) @ basis
        decode = lambda z: z @ basis.T + mean
        weights = {'out': basis.tolist(), 'outBias': mean.tolist()}
    return encode, decode, {'rank': rank, 'width': width, **weights}


def encode_region(codec_functions, field, low):
    encode, decode, _ = codec_functions
    z = encode(residual_blocks(field, low))
    scale = np.maximum(np.max(np.abs(z), axis=0) / 127, 1e-7).astype(np.float32)
    q = np.clip(np.rint(z / scale), -127, 127).astype('i1')
    result = low + blend_blocks(decode(q * scale), len(field))
    return {'scales': scale.tolist(), 'codes': binary(q)}, result.astype(np.float32)


def errors(reference, prediction):
    e = (prediction - reference)[HALO:-HALO, HALO:-HALO]
    grade = np.hypot(e[1:-1, 2:] - e[1:-1, :-2], e[2:, 1:-1] - e[:-2, 1:-1])
    return {'mae': float(np.abs(e).mean()), 'slope': float(grade.mean() * 0.5),
            'p95': float(np.quantile(np.abs(e), 0.95))}


def average(rows):
    return {k: float(np.mean([r[k] for r in rows])) for k in rows[0]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('data', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--epochs', type=int, default=45)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    meta = json.loads((args.data / 'metadata.json').read_text())
    n = meta['size']
    if n % STRIDE != 1 or n <= 2 * HALO + 2 or args.epochs < 1:
        raise ValueError('Expected an aligned comparison grid and a positive number of epochs.')
    def load(split, i, target):
        return np.fromfile(args.data / f'{split}-{i}-{target}.f32', dtype='<f4').reshape(n, n)
    rng = np.random.default_rng(14509)
    num_training = len(meta['regions']['train'])
    development = [load('train', i, 'teacher') for i in range(num_training) if i % 5 == 4]
    data = []
    for i in range(num_training):
        if i % 5 == 4:
            continue
        teacher = load('train', i, 'teacher')
        proto = load('train', i, 'proto')
        data += [residual_blocks(teacher, anchors(teacher, STRIDE)[1]),
                 residual_blocks(proto, anchors(proto, STRIDE)[1])[::4]]
    data = np.concatenate(data)
    mean = data.mean(0)
    centered = data - mean
    _, vectors = np.linalg.eigh(centered.T @ centered)
    dev_baselines = {str(stride): average([errors(h, anchors(h, stride)[1]) for h in development]) for stride in (2, 4)}
    candidates, architectures = {}, []
    anchor_bytes = 2 * ((n - 1) // STRIDE + 1) ** 2 + 8
    for rank, width in ((4, 0), (6, 0), (4, 12), (6, 16), (8, 20)):
        name = f'{rank}→{width}→64' if width else f'Linear {rank}→64'
        basis = vectors[:, -rank:][:, ::-1].copy()
        candidate = codec(data, mean, basis, width, args.epochs, rng)
        candidates[name] = candidate
        results = [errors(h, encode_region(candidate, h, anchors(h, STRIDE)[1])[1]) for h in development]
        bytes_used = anchor_bytes + ((n + STRIDE - 1) // STRIDE + 1) ** 2 * rank + 4 * rank
        row = {'name': name, 'bytes': bytes_used, **average(results)}
        architectures.append(row)
        print(json.dumps(row), flush=True)
    winner = min((r for r in architectures if r['bytes'] <= BUDGET),
                 key=lambda r: r['mae'] + 0.35 * r['slope'])
    winner_name = winner['name']

    holdout = []
    for i, site in enumerate(meta['regions']['holdout']):
        encodings = {}
        for target in ('teacher', 'runevision'):
            field = load('holdout', i, target)
            low, coarse = anchors(field, STRIDE)
            high, interpolated = anchors(field, 2)
            packed, reconstruction = encode_region(candidates[winner_name], field, coarse)
            encodings[target] = {'low': low, 'high': high, **packed}
            holdout.append({'site': i, 'target': target,
                            'cubic128': errors(field, coarse), 'cubic64': errors(field, interpolated),
                            'decoder': errors(field, reconstruction)})
        if i == 1:
            reference = load('holdout', i, 'teacher')
            coarse = anchors(reference, STRIDE)[1]
            encodings['ablation'] = {name: encode_region(model, reference, coarse)[0] for name, model in candidates.items()}
        save(args.output / f'site-{i}.json', {'site': site, 'encodings': encodings})
    save(args.output / 'decoder.json', {
        'version': 1, 'size': n, 'spacing': meta['spacing'], 'seaLevel': meta['seaLevel'], 'age': meta['age'],
        'unitMetres': UNIT_M, 'chosen': winner_name, 'budget': BUDGET,
        'trainingRegions': num_training - len(development), 'developmentRegions': len(development),
        'samples': len(data), 'epochs': args.epochs,
        'architectures': architectures, 'devBaselines': dev_baselines,
        'models': {name: candidate[2] for name, candidate in candidates.items()},
        'holdout': holdout,
    })


def save(path, obj):
    path.write_text(json.dumps(obj, separators=(',', ':'), allow_nan=False) + '\n')


if __name__ == '__main__':
    main()
