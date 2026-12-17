"""Ground-level perspective views of a height grid (software renderer, painter's algorithm per screen column).

Colours: slope- and height-based land, alluvium tint, hillshade, water at its own level, aerial haze.
"""
from __future__ import annotations

import numpy as np
from PIL import Image

from .render import hillshade


def _colour(h, slope, shade, alluv, water_depth, sea_level):
    grass = np.array([96, 124, 70.0])
    dry = np.array([150, 140, 98.0])
    rock = np.array([128, 120, 112.0])
    snow = np.array([238, 240, 245.0])
    sand = np.array([186, 172, 128.0])
    t_rock = np.clip((slope - 0.55) / 0.35, 0, 1)[..., None]
    t_dry = np.clip((h - 900) / 1400, 0, 1)[..., None]
    t_snow = np.clip((h - 2900) / 500, 0, 1)[..., None] * (1 - 0.7 * t_rock)
    base = grass * (1 - t_dry) + dry * t_dry
    base = base * (1 - t_rock) + rock * t_rock
    base = base * (1 - t_snow) + snow * t_snow
    if alluv is not None:
        ta = np.clip(alluv / 8.0, 0, 1)[..., None] * (1 - t_rock)
        base = base * (1 - 0.5 * ta) + sand * 0.5 * ta
    c = base * (0.30 + 0.85 * shade[..., None])
    wet = water_depth > 0.05
    c[wet] = np.array([52, 92, 138.0]) * 0.85 + c[wet] * 0.15
    return c


def perspective(h, dx, cam_xy, cam_z_above, heading_deg, pitch=-0.12, fov_deg=70, width=960, height=540,
                far=None, water_depth=None, alluvium=None, sea_level=-50.0, haze=(178, 196, 214), exaggeration=1.0,
                ice=None):
    """h: 2D grid (rows y). cam_xy in grid cells. cam_z_above: metres above ground. heading 0 = +x (columns).
    Returns a PIL image."""
    ny, nx = h.shape
    H = h * exaggeration
    wd = np.zeros_like(h) if water_depth is None else water_depth
    surf = H + wd * exaggeration  # water drawn at its surface
    gy, gx = np.gradient(h, dx)
    slope = np.hypot(gx, gy)
    shade = hillshade(h, dx, azimuth=300, altitude=35)
    col = _colour(h, slope, shade, alluvium, wd, sea_level)
    if ice is not None:          # glacier ice: shaded white
        col = np.where(ice[..., None], np.array([232.0, 238.0, 246.0]) * (0.55 + 0.45 * shade[..., None]), col)
    cx, cy = cam_xy
    i0 = int(np.clip(round(cx), 0, nx - 1))
    j0 = int(np.clip(round(cy), 0, ny - 1))
    cz = surf[j0, i0] + cam_z_above
    far = far or (max(nx, ny) * dx)
    hd = np.radians(heading_deg)
    fov = np.radians(fov_deg)
    img = np.empty((height, width, 3))
    img[:] = np.array(haze, np.float64)
    ybuf = np.full(width, height, np.int64)  # lowest drawn row per column (front-to-back)
    ang = hd + (np.arange(width) / (width - 1) - 0.5) * fov
    ca, sa = np.cos(ang), np.sin(ang)
    corr = np.cos(ang - hd)
    focal = (width / 2) / np.tan(fov / 2)
    horizon = height / 2 - pitch * focal
    z = dx * 0.5
    dz = dx * 0.25
    while z < far:
        px = cx + ca * z / dx
        py = cy + sa * z / dx
        ok = (px >= 0) & (px < nx - 1) & (py >= 0) & (py < ny - 1)
        if ok.any():
            ii = np.clip(px.astype(np.int64), 0, nx - 2)
            jj = np.clip(py.astype(np.int64), 0, ny - 2)
            tx = px - ii
            ty = py - jj
            hs = ((surf[jj, ii] * (1 - tx) + surf[jj, ii + 1] * tx) * (1 - ty)
                  + (surf[jj + 1, ii] * (1 - tx) + surf[jj + 1, ii + 1] * tx) * ty)
            zz = z * corr
            sy = (horizon - (hs - cz) / zz * focal).astype(np.int64)
            sy = np.clip(sy, 0, height)
            draw = ok & (sy < ybuf)
            if draw.any():
                t_x, t_y = tx[:, None], ty[:, None]
                c = ((col[jj, ii] * (1 - t_x) + col[jj, ii + 1] * t_x) * (1 - t_y)
                     + (col[jj + 1, ii] * (1 - t_x) + col[jj + 1, ii + 1] * t_x) * t_y)
                fog = 1 - np.exp(-z / (far * 0.45))
                c = c * (1 - fog[..., None] if np.ndim(fog) else 1 - fog) + np.array(haze) * fog
                cols = np.nonzero(draw)[0]
                r0 = int(sy[cols].min())
                r1 = int(ybuf[cols].max())
                rows = np.arange(r0, r1)[:, None]
                m = (rows >= sy[cols][None, :]) & (rows < ybuf[cols][None, :])
                rr, kk = np.nonzero(m)
                img[rr + r0, cols[kk]] = c[cols[kk]]
                ybuf = np.where(draw, sy, ybuf)
        z += dz
        dz = dx * 0.25 * (1 + z / (dx * 120))
    # sky gradient above the terrain
    rows = np.arange(height)[:, None]
    sky = np.array([120, 160, 210.0]) * (1 - rows / height)[..., None] + np.array(haze) * (rows / height)[..., None]
    mask = rows < ybuf[None, :]
    img[mask] = np.broadcast_to(sky, (height, width, 3))[mask]
    return Image.fromarray(np.clip(img, 0, 255).astype(np.uint8))
