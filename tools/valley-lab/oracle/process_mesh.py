"""Direction-independent sampling for the regional process mesh."""

import numpy as np
from scipy.spatial import cKDTree


def projected_jitter_points(raster_points, preserve, size, spacing, metadata, seed=30241):
    """Jitter grid nodes from spherical positions in a shared local projection.

    Equal grid positions in shifted windows with the same projection receive
    equal offsets. This does not make grids in different projections coincide.
    """
    try:
        radius = float(metadata["radius"])
        lat, lon = np.deg2rad([metadata["lat"], metadata["lon"]])
        south, east = metadata.get("originSouthEastM", (0., 0.))
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("projection-jittered meshes require spherical projection metadata") from error
    if not np.isfinite([radius, lat, lon, south, east, spacing]).all() or radius <= 0 or spacing <= 0:
        raise ValueError("projection metadata and spacing must be finite and positive")
    rows, cols = (size, size) if isinstance(size, int) else size
    if raster_points.shape != (rows * cols, 2) or preserve.shape != (rows, cols):
        raise ValueError("raster points and preserved mask must match the grid")
    centre = np.array([np.cos(lat) * np.cos(lon), np.sin(lat), np.cos(lat) * np.sin(lon)])
    e = np.array([-np.sin(lon), 0., np.cos(lon)])
    s = np.array([np.sin(lat) * np.cos(lon), -np.cos(lat), np.sin(lat) * np.sin(lon)])
    x = (raster_points[:, 0] - (cols - 1) * .5) * spacing + east
    y = (raster_points[:, 1] - (rows - 1) * .5) * spacing + south
    direction = centre + np.outer(x / radius, e) + np.outer(y / radius, s)
    direction /= np.linalg.norm(direction, axis=1)[:, None]
    xyz = np.floor(direction * (radius / spacing)).astype(np.int64).astype(np.uint32)

    def hashed(salt):
        h = (xyz[:, 0] * np.uint32(0x9E3779B1) ^ xyz[:, 1] * np.uint32(0x85EBCA77) ^
             xyz[:, 2] * np.uint32(0xC2B2AE3D) ^ np.uint32(seed + salt))
        h ^= h >> 16
        h *= np.uint32(0x7FEB352D)
        h ^= h >> 15
        h *= np.uint32(0x846CA68B)
        h ^= h >> 16
        return h.astype(np.float64) / 2**32

    result = raster_points.copy()
    movable = ~preserve.ravel()
    result[movable, 0] += .76 * (hashed(0)[movable] - .5)
    result[movable, 1] += .76 * (hashed(7919)[movable] - .5)
    return result


def blue_noise_points(raster_points, preserve, size, seed=89317):
    """Keep the wet and boundary samples, then pack independent random points."""
    rng = np.random.default_rng(seed)
    fixed = raster_points[preserve.ravel()]
    separation = .71
    limit = size - 1
    trials = rng.uniform(0., limit, size=(7 * limit**2, 2))
    if len(fixed):
        distance, _ = cKDTree(fixed).query(trials)
        trials = trials[distance >= separation]
    stride = int(limit / separation) + 3
    first = [-1] * stride**2
    following = []
    accepted = []
    squared_separation = separation**2
    # Use Python numbers in the inner loop to keep this independent of
    # a JIT and avoid allocating vector temporaries for every candidate.
    for x, y in zip(*trials.T.tolist()):
        i, j = int(x / separation), int(y / separation)
        clear = True
        for a in range(i, i + 3):
            for b in range(j, j + 3):
                candidate = first[a * stride + b]
                while candidate >= 0:
                    ax, ay = accepted[candidate]
                    if (x - ax)**2 + (y - ay)**2 < squared_separation:
                        clear = False
                        break
                    candidate = following[candidate]
                if not clear:
                    break
            if not clear:
                break
        if clear:
            cell = (i + 1) * stride + j + 1
            following.append(first[cell])
            first[cell] = len(accepted)
            accepted.append((x, y))
    return np.concatenate((fixed, np.asarray(accepted).reshape(-1, 2)))
