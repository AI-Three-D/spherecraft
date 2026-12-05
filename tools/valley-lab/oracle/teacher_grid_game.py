"""Adapt SphereCraft's sampled land and authored water to TeacherGrid."""
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path

import numpy as np

from climate_water import climate_water
from teacher_grid import LAND, LAKE, OCEAN, TeacherGrid


@dataclass(frozen=True)
class GameGridConfig:
    """Defaults reproduce the existing oracle's climate and rock mappings."""

    dry_humidity: float = .23
    humidity_span: float = .56
    minimum_runoff: float = .25
    runoff_range: float = 1.5
    basalt_hardness: float = .73
    granite_hardness: float = .86
    sedimentary_hardness: float = .30
    base_erodibility: float = 1.35
    convergence_uplift: float = .00028
    runoff_model: str = 'proxy'
    max_cut_m: float | None = None
    max_fill_m: float | None = None


def load_game_grid(path, config=GameGridConfig(), *, owner_directory=None):
    """Return an explicit grid and its original projection metadata.

    This adapter imports only lakes and ocean already present in the sample.
    River geometry must be supplied separately by the shared water authority.
    """
    path = Path(path)
    meta = json.loads(path.with_suffix(".json").read_text())
    n = meta["size"]
    if not isinstance(n, int) or n < 3 or path.stat().st_size != n * n * 13 * 4:
        raise ValueError("invalid SphereCraft terrain sample size")
    if config.humidity_span <= 0:
        raise ValueError("humidity_span must be positive")
    data = np.memmap(path, dtype="<f4", mode="r", shape=(n, n, 13))
    raw, authored, level, rel, owner, humidity, temperature, _, convergence, basalt, granite, sedimentary, _ = (
        np.moveaxis(data, -1, 0)
    )
    sea = float(meta["seaLevel"])
    with np.errstate(over='ignore',invalid='ignore'):
        sea_float=np.float32(sea)
        dry_sea_float=np.nextafter(sea_float,np.float32(np.inf))
    if not np.isfinite(sea) or not np.isfinite(sea_float) or not np.isfinite(dry_sea_float):raise ValueError('invalid game sea level')
    # The game's ocean stage and terrain height are both evaluated as f32.
    sea=float(sea_float)
    shore = np.clip((rel.astype(float) - 1.02) / .22, 0., 1.)
    shore = np.where(owner >= 0, 1. - shore**2 * (3. - 2. * shore), 0.)
    height = raw * (1. - shore) + authored * shore
    ocean = authored <= sea
    lake = (owner >= 0) & (rel < 1.) & (authored < level) & ~ocean
    water = lake | ocean
    height[water] = authored[water]
    kind = np.full((n, n), LAND, dtype=np.uint8)
    kind[lake] = LAKE
    kind[ocean] = OCEAN
    levels = np.where(lake, level, np.where(ocean, sea, np.nan))
    lake_owner=None;owner_namespace=None
    if owner_directory is not None:
        directory=Path(owner_directory);report=json.loads((directory/'report.json').read_text());owner_path=directory/'owner.u32'
        def digest(file):
            with file.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()
        if (report['sampleSHA256']!=digest(path) or report['siteMetadataSHA256']!=digest(path.with_suffix('.json')) or
            report['worldFingerprint']!=meta.get('worldFingerprint') or report['size']!=n or
            report['ownerSHA256']!=digest(owner_path) or owner_path.stat().st_size!=n*n*4):
            raise ValueError('lake owner sidecar does not match the sampled site')
        lake_owner=np.fromfile(owner_path,dtype='<u4').reshape(n,n)
        if np.any(lake & (lake_owner==0)) or np.any((~lake)&(lake_owner!=0)):
            raise ValueError('lake owner sidecar is incomplete or conflicts with the water mask')
        owner_namespace=report['waterManifestSHA256']
    # The game's ocean covers ground below sea level even far inland. Preserve
    # dry land above it, including after float32 export. A dry input that
    # already conflicts with the float32 ocean is not silently relabelled or
    # raised. Sample-level constraints do not certify the shore between grid
    # points; fine-water guarding is still required there.
    if np.any(np.asarray(height[~water],dtype=np.float32)<=sea):
        raise ValueError('sampled dry terrain conflicts with the game ocean level')
    # A blended double-precision input can sit below this f32 value while
    # still rounding to it. Preserve that input rather than raising it.
    sea_floor=np.minimum(height,float(dry_sea_float))
    # Preserve the authored dry portion of each lake containment area. This is
    # a constraint from the input, not permission to add a new water body.
    contained_dry = (owner >= 0) & (rel < 1.) & ~water
    dry_floor = np.where(contained_dry, np.maximum(sea_floor, level), sea_floor)
    if config.runoff_model == 'proxy':
        wetness = np.clip((humidity.astype(float) - config.dry_humidity) / config.humidity_span, 0., 1.)
        runoff = config.minimum_runoff + config.runoff_range * wetness**2 * (3. - 2. * wetness)
    elif config.runoff_model == 'climate':
        runoff = climate_water(temperature.astype(float)*70. - 30., humidity)['runoff']
    else:
        raise ValueError('unknown runoff model')
    hardness = (config.basalt_hardness * basalt + config.granite_hardness * granite +
                config.sedimentary_hardness * sedimentary)
    erodibility = config.base_erodibility - hardness.astype(float)
    uplift = config.convergence_uplift * convergence.astype(float)
    grid = TeacherGrid(height, meta["spacing"], water_kind=kind, water_level=levels,
                       dry_floor=dry_floor, runoff=runoff, erodibility=erodibility,
                       uplift=uplift, max_cut=config.max_cut_m, max_fill=config.max_fill_m,
                       lake_owner=lake_owner,lake_owner_namespace=owner_namespace)
    grid.meta = meta
    return grid, meta
