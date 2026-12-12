"""oracle/flats.py: slope and flat widths in metres on the sphere, whatever the place on a face. Run:
    python -m unittest discover -s tools/erosion-oracle/tests
"""
import json
import os
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oracle import flats, sphere  # noqa: E402

R = 131072.0


def level_with_disc(d, N, centre, radius_m, slope=0.2):
    """A level whose land is flat within radius_m (on the sphere) of `centre` and rises at `slope` outside."""
    xyz = sphere.planet_xyz(N, R)
    c = np.asarray(centre, float) / np.linalg.norm(centre)
    dist = R * np.arccos(np.clip(xyz @ c / R, -1, 1))
    h = 1000.0 + slope * np.maximum(dist - radius_m, 0.0)
    np.save(os.path.join(d, 'h.npy'), h.astype(np.float32))
    np.save(os.path.join(d, 'ocean.npy'), np.zeros(6 * N * N, np.uint8))
    np.save(os.path.join(d, 'ice_flux.npy'), np.zeros(6 * N * N, np.float32))
    np.save(os.path.join(d, 'temp.npy'), np.full(6 * N * N, 10.0, np.float32))
    json.dump({'N': N, 'radius': R, 'sea_level': 0.0}, open(os.path.join(d, 'meta.json'), 'w'))


class Flats(unittest.TestCase):
    def test_slope_is_metric_everywhere(self):
        # h = 0.1 R latitude: a 10 % slope everywhere off the poles, at face centres (cells 2R/N) and corners alike
        N = 128
        xyz = sphere.planet_xyz(N, R)
        lat = np.arcsin(xyz[:, 1] / R)
        s = flats.metric_slope(0.1 * R * lat, N, R, smooth=False).reshape(-1)
        keep = np.abs(lat) < np.radians(60)
        self.assertLess(np.abs(s[keep] / 0.1 - 1).max(), 0.03)

    def test_disc_width_at_centre_edge_and_corner(self):
        # a 16 km flat disc reads 16 km wherever it lies: at a face centre (where a cell is 27 % wider than
        # pi R / 2N), across a face edge and at a cube corner (three faces)
        N = 512
        cell = 2 * R / N
        for centre in [(0, 0, 1), (1, 0, 1), (1, 1, 1)]:
            with tempfile.TemporaryDirectory() as d:
                level_with_disc(d, N, centre, 8000.0)
                out, top = flats.measure(d, flat=0.04, close_m=400.0)
                self.assertAlmostEqual(out['widest_km'] * 1000, 16000.0, delta=3 * cell, msg=str(centre))
                self.assertEqual(out['>20km'], 0.0)
                c = np.asarray(centre, float) / np.linalg.norm(centre) * R
                self.assertLess(np.linalg.norm(np.array(top[0]['at']) - c), 2 * cell, msg=str(centre))

    def test_area_weighted_share(self):
        # the flat share is the disc's area over the planet's, not its count of cells
        N = 256
        with tempfile.TemporaryDirectory() as d:
            level_with_disc(d, N, (1, 1, 1), 20000.0)
            out, _ = flats.measure(d, flat=0.04, close_m=400.0)
            disc = 2 * np.pi * R * R * (1 - np.cos(20000.0 / R))
            self.assertAlmostEqual(out['flat'], disc / (4 * np.pi * R * R), delta=0.0015)


if __name__ == '__main__':
    unittest.main()
