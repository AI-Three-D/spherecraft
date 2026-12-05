"""Make comparable overhead blind pairs from the provisional saved fields."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter


def sha(path):
    return hashlib.file_digest(path.open('rb'), 'sha256').hexdigest()


def hillshade(height):
    gy, gx = np.gradient(height, 64.)
    shade = (-.45 * gx + .45 * gy + .77) / np.sqrt(gx*gx + gy*gy + 1.)
    return np.uint8(np.round(np.clip(shade, 0., 1.) * 255.))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('data', type=Path)
    p.add_argument('output', type=Path)
    args = p.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    sources = {
        'beni': ('reference-crops/beni.npz', 'Rio Beni reference', True),
        'madre': ('reference-crops/madre.npz', 'Alto Madre de Dios reference', True),
        'huallaga': ('reference-crops/huallaga.npz', 'Huallaga reference', True),
        'lakes': ('general-stochastic-2026-11-30/lakes.npz', 'Spawn lake district, provisional teacher', False),
        'lowland': ('general-stochastic-2026-11-30/lowland.npz', 'Cold lowland, provisional teacher', False),
        'coast': ('general-stochastic-2026-11-30/coast.npz', 'Coast, provisional teacher', False),
    }
    # Opaque names avoid identifying either side before reveal.
    keys = ('coast', 'beni', 'madre', 'lakes', 'lowland', 'huallaga')
    records = {}
    for i, key in enumerate(keys):
        relative, name, reference = sources[key]
        path = args.data / relative
        data = np.load(path)
        if reference:
            height = np.where(data['wet'], data['stage'], data['height'])
            height = gaussian_filter(height, .65)[::2, ::2]
        else:
            height = np.where(data['water_kind'] != 0, data['water_level'], data['after'])
        if height.shape != (257, 257) or not np.isfinite(height).all():
            raise ValueError(f'{key} is not a finite 16.384 km sample')
        filename = f'field-{i+1}.png'
        image = Image.fromarray(hillshade(height), mode='L').resize((771, 771), Image.Resampling.BILINEAR)
        image.save(args.output / filename)
        records[key] = {'source': filename, 'name': name, 'inputSHA256': sha(path)}
    pairs = [{'view': 'Overhead · 16.384 km', 'images': [records[a], records[b]]}
             for a, b in (('coast', 'beni'), ('madre', 'lakes'), ('lowland', 'huallaga'))]
    (args.output / 'pairs.json').write_text(json.dumps(pairs, indent=2) + '\n')
    print(f'Wrote {len(pairs)} comparable pairs to {args.output}')


if __name__ == '__main__':
    main()
