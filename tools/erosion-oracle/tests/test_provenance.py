"""Provenance of a level: the planet radius at every boundary, and the tectonic forcing a child adopts from its
parent (levels.check_radius, forcing_record, adopt_parent_forcing). Run:
    python -m unittest discover -s tools/erosion-oracle/tests
"""
import json
import os
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oracle import levels, tectonics  # noqa: E402


def write_parent(d, tectonic=True, record=True):
    meta = {"N": 8, "radius": levels.R_PLANET, "tectonic": tectonic, "sea_level": 0.0}
    if tectonic and record:
        meta["forcing"] = levels.forcing_record(d)
    json.dump(meta, open(os.path.join(d, "meta.json"), "w"))


class Radius(unittest.TestCase):
    def test_refuses_missing_invalid_and_other_planets(self):
        for bad in (None, "x", float("nan"), float("inf"), 0.0, -levels.R_PLANET, 2 * levels.R_PLANET):
            with self.assertRaises(SystemExit, msg=repr(bad)):
                levels.check_radius(bad, "test input")
        levels.check_radius(levels.R_PLANET, "test input")
        levels.check_radius(str(levels.R_PLANET), "test input")

    def test_input_without_manifest_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "planet.f32")
            with self.assertRaises(SystemExit):
                levels.check_radius(levels.input_radius(path), path)

    def test_parent_of_another_planet_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            json.dump({"N": 8, "radius": 2 * levels.R_PLANET}, open(os.path.join(d, "meta.json"), "w"))
            with self.assertRaises(SystemExit):
                levels.open_parent(d)


class Forcing(unittest.TestCase):
    def setUp(self):
        self.saved = levels.forcing_config()
        self.uplift = tectonics.uplift_rate

    def tearDown(self):
        tectonics.uplift_rate = self.uplift
        levels.apply_forcing_config(self.saved)

    def test_child_replays_the_parents_constants(self):
        # the parent ran with other hill-country and swell constants than this process has: the child takes them
        with tempfile.TemporaryDirectory() as d:
            levels.apply_forcing_config({"HILLS": 0.25, "tectonics.SWELL": 0.3})
            write_parent(d)
            levels.apply_forcing_config(self.saved)
            self.assertNotEqual(tectonics.HILLS, 0.25)
            out = levels.adopt_parent_forcing(d)
            self.assertEqual((tectonics.HILLS, tectonics.SWELL), (0.25, 0.3))
            self.assertEqual(out["from_parent"], os.path.abspath(d))
            np.testing.assert_array_equal(levels.forcing_fingerprint(), np.load(os.path.join(d, levels.FORCING_FILE)))

    def test_changed_code_is_refused(self):
        # a formula changed since the parent was built: its constants alone no longer give its history
        with tempfile.TemporaryDirectory() as d:
            write_parent(d)
            tectonics.uplift_rate = lambda p, t, **kw: 1.01 * self.uplift(p, t, **kw)
            with self.assertRaises(SystemExit):
                levels.adopt_parent_forcing(d)

    def test_unknown_constant_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            write_parent(d)
            meta = json.load(open(os.path.join(d, "meta.json")))
            meta["forcing"]["config"]["tectonics.NO_SUCH"] = 1.0
            json.dump(meta, open(os.path.join(d, "meta.json"), "w"))
            with self.assertRaises(SystemExit):
                levels.adopt_parent_forcing(d)

    def test_legacy_parent_needs_an_explicit_choice(self):
        with tempfile.TemporaryDirectory() as d:
            write_parent(d, record=False)
            env = os.environ.pop("ORACLE_LEGACY_FORCING", None)
            try:
                with self.assertRaises(SystemExit):
                    levels.adopt_parent_forcing(d)
                cfg = os.path.join(d, "legacy.json")
                json.dump({"tectonics.HILLS": 0.25}, open(cfg, "w"))
                os.environ["ORACLE_LEGACY_FORCING"] = cfg
                out = levels.adopt_parent_forcing(d)
                self.assertEqual(tectonics.HILLS, 0.25)
                self.assertEqual(out["legacy_overrides"], {"tectonics.HILLS": 0.25})
            finally:
                os.environ.pop("ORACLE_LEGACY_FORCING", None)
                if env is not None:
                    os.environ["ORACLE_LEGACY_FORCING"] = env

    def test_non_tectonic_parent(self):
        with tempfile.TemporaryDirectory() as d:
            write_parent(d, tectonic=False)
            self.assertIsNone(levels.adopt_parent_forcing(d))

    def test_legacy_files_name_real_constants(self):
        here = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "legacy_forcing")
        for f in sorted(os.listdir(here)):
            if f.endswith(".json"):
                levels.apply_forcing_config(json.load(open(os.path.join(here, f))))


if __name__ == "__main__":
    unittest.main()
