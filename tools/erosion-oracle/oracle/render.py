"""Shaded-relief maps with water: the review images for every level."""
from __future__ import annotations

import numpy as np
from PIL import Image

_LAND = np.array([
    # height (m), rgb
    (-50, (92, 128, 74)), (200, (120, 150, 84)), (600, (160, 168, 100)), (1200, (176, 156, 112)),
    (2000, (150, 128, 108)), (2800, (170, 160, 156)), (3600, (235, 235, 240)),
], dtype=object)


def _land_rgb(h):
    hs = np.array([float(a) for a, _ in _LAND])
    cs = np.array([c for _, c in _LAND], np.float64)
    out = np.empty(h.shape + (3,))
    for k in range(3):
        out[..., k] = np.interp(h, hs, cs[:, k])
    return out


def hillshade(h, dx, dy=None, azimuth=315.0, altitude=40.0, exaggeration=1.0):
    dy = dx if dy is None else dy
    gy, gx = np.gradient(h * exaggeration, dy, dx)
    az = np.radians(azimuth)
    alt = np.radians(altitude)
    slope = np.arctan(np.hypot(gx, gy))
    aspect = np.arctan2(-gx, gy)
    s = np.sin(alt) * np.cos(slope) + np.cos(alt) * np.sin(slope) * np.cos(az - aspect)
    return np.clip(s, 0, 1)


def render(h, dx, sea_level=-50.0, lake_depth=None, river_q=None, river_q_min=1.0, river_q_max=None,
           alluvium=None, exaggeration=1.0, ocean=None, scale=1):
    """h: 2D heights (rows = y, origin lower). lake_depth: water depth on lakes (m). river_q: discharge m^3/s.
    Returns a PIL image (north up = increasing row index drawn at top)."""
    shade = hillshade(h, dx, exaggeration=exaggeration)
    rgb = _land_rgb(h)
    if alluvium is not None:
        a = np.clip(alluvium / 20.0, 0, 1)[..., None]
        rgb = rgb * (1 - 0.35 * a) + np.array([196, 186, 140]) * 0.35 * a
    rgb = rgb * (0.35 + 0.75 * shade[..., None])
    if ocean is None:
        ocean = h <= sea_level
    rgb[ocean] = np.array([38, 70, 118]) * (0.8 + 0.2 * shade[ocean, None])
    if lake_depth is not None:
        lk = (lake_depth > 0.5) & ~ocean
        rgb[lk] = np.array([60, 110, 170])
    if river_q is not None:
        qmax = river_q_max or max(float(np.nanmax(river_q)), river_q_min * 10)
        rv = (river_q >= river_q_min) & ~ocean
        t = np.clip(np.log(np.maximum(river_q, 1e-9) / river_q_min) / np.log(qmax / river_q_min), 0, 1)
        col = np.array([70, 130, 210])
        alpha = (0.55 + 0.45 * t)[..., None]
        rgb[rv] = rgb[rv] * (1 - alpha[rv]) + col * alpha[rv]
    img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)[::-1])
    if scale != 1:
        img = img.resize((img.width * scale, img.height * scale), Image.NEAREST)
    return img


def label(img, text):
    from PIL import ImageDraw
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, 8 * len(text) + 8, 16], fill=(0, 0, 0))
    d.text((4, 2), text, fill=(255, 255, 255))
    return img


def grid(images, cols, pad=4, bg=(20, 20, 20)):
    w = max(i.width for i in images)
    hgt = max(i.height for i in images)
    rows = (len(images) + cols - 1) // cols
    out = Image.new("RGB", (cols * w + (cols + 1) * pad, rows * hgt + (rows + 1) * pad), bg)
    for k, im in enumerate(images):
        r, c = divmod(k, cols)
        out.paste(im, (pad + c * (w + pad), pad + r * (hgt + pad)))
    return out
