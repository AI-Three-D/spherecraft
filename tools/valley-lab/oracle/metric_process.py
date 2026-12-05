"""Bake erosion at a fixed process spacing and evaluate its displacement on sampled land."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time

import numpy as np
from scipy.ndimage import map_coordinates

from compare import lake_spill_check
from run import Terrain


def process_sample(sample, source, spacing, folder):
    pitch = source.dx
    if spacing < pitch or spacing % pitch:
        raise ValueError("Process spacing must be an integer multiple of sample spacing.")
    stride = spacing // pitch
    if (source.base.shape[0] - 1) % (2 * stride):
        raise ValueError("The process grid must have a sample at the exact domain centre and rim.")
    if stride == 1:
        return sample
    path = folder / "process.f32"
    values = source.samples[::stride, ::stride].copy()
    values.tofile(path)
    meta = {**source.meta, "size": values.shape[0], "spacing": spacing}
    path.with_suffix(".json").write_text(json.dumps(meta))
    return path


def evaluate_displacement(source, process, result):
    stride = process.dx // source.dx
    if stride == 1:
        height = result.copy()
    else:
        # Preserve the authored detail at the destination pitch. Interpolate only
        # the erosion displacement, so coincident process vertices stay exact.
        positions = np.indices(source.base.shape, dtype=float) / stride
        displacement = map_coordinates(result - process.base, positions, order=1)
        height = source.base + displacement
    source.constrain(height)
    return height


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("parent", type=Path)
    parser.add_argument("samples", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--process-spacing", type=int, default=16)
    leading, solver = parser.parse_known_args()
    terrain = Terrain(leading.samples)
    start = time.monotonic()
    leading.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="spherecraft-process-") as tmp:
        folder = Path(tmp)
        sample = process_sample(leading.samples, terrain, leading.process_spacing, folder)
        process = Terrain(sample)
        raw = folder / "solve.npz"
        args = [sys.executable, "-B", str(Path(__file__).with_name("run.py")), str(leading.parent), str(sample), str(raw)]
        subprocess.run([*args, *solver], check=True)
        with np.load(raw) as fields:
            final = evaluate_displacement(terrain, process, fields["height"])
            soil = fields["soil"]
            if soil.size and process.dx != terrain.dx:
                positions = np.indices(terrain.base.shape, dtype=float) * (terrain.dx / process.dx)
                soil = map_coordinates(soil, positions, order=1)
                soil[terrain.water] = 0
            np.savez(leading.output, height=final.astype("f4"), initial=terrain.base.astype("f4"),
                     outer=fields["outer"], soil=soil, processHeight=fields["height"])
        meta = json.loads(raw.with_suffix(".json").read_text())
    result = {
        **meta, "processSpacing": process.dx, "processSize": process.base.shape[0],
        "fineSpacing": terrain.dx, "fineSize": terrain.base.shape[0],
        "fineWetHeightMaxDelta": float(np.max(abs(final[terrain.water] - terrain.base[terrain.water]), initial=0)),
        "fineLakeFootprintChanges": terrain.lake_footprint_changes(final),
        "fineLakeCells": int(terrain.lake.sum()), "fineAuthoredWet": int(terrain.water.sum()),
        "endToEndSeconds": time.monotonic() - start,
    }
    if terrain.lake.any():
        result["lakeSpillCheck"] = lake_spill_check(terrain, final)
    leading.output.with_suffix(".json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
