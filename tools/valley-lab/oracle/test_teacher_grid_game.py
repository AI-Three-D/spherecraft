import json
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np

from teacher_grid import LAKE, LAND
from teacher_grid_game import GameGridConfig, load_game_grid


class GameTeacherGridTests(unittest.TestCase):
    def test_game_sample_imports_only_existing_water_and_protects_dry_containment(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "site.f32"
            data = np.zeros((9, 9, 13), dtype="<f4")
            data[..., 0:2] = 200.
            data[..., 2] = -1e9
            data[..., 3] = 9.
            data[..., 4] = -1.
            data[..., 5] = .5
            data[..., 8] = .2
            data[..., 9] = 1.
            data[3:6, 3:6, 0:2] = 90.
            data[3:6, 3:6, 2] = 100.
            data[3:6, 3:6, 3] = .5
            data[3:6, 3:6, 4] = 0.
            data[2, 4, 0:2] = 110.
            data[2, 4, 2] = 100.
            data[2, 4, 3] = .9
            data[2, 4, 4] = 0.
            path.write_bytes(data.tobytes())
            path.with_suffix(".json").write_text(json.dumps({"size": 9, "spacing": 16, "seaLevel": -50,"worldFingerprint":"a"*64}))
            grid, meta = load_game_grid(path)
            self.assertEqual(meta["spacing"], 16)
            self.assertEqual(int(grid.lake.sum()), 9)
            self.assertEqual(int(grid.ocean.sum()), 0)
            self.assertEqual(int(grid.river.sum()), 0)
            self.assertEqual(grid.water_kind[4, 4], LAKE)
            self.assertEqual(grid.water_kind[2, 4], LAND)
            self.assertEqual(grid.base[4, 4], 90.)
            self.assertEqual(grid.level[4, 4], 100.)
            self.assertEqual(grid.floor[2, 4], 100.)
            output = grid.base.copy()
            output[2, 4] = 80.
            output[1, 1] = -100.
            grid.constrain(output)
            self.assertEqual(output[2, 4], 100.)
            self.assertGreater(float(np.float32(output[1, 1])),meta['seaLevel'])
            self.assertEqual(int(grid.finish(output).water_kind.sum()), 9)
            climate, _ = load_game_grid(path, GameGridConfig(runoff_model='climate'))
            self.assertGreater(climate.rain[1, 1], 0.)
            self.assertNotEqual(climate.rain[1, 1], grid.rain[1, 1])
            np.testing.assert_array_equal(climate.water_kind, grid.water_kind)
            bounded,_=load_game_grid(path,GameGridConfig(max_cut_m=5.,max_fill_m=3.))
            self.assertEqual(bounded.max_change_m,5.)
            self.assertTrue(np.all(bounded.rain[bounded.water]==0.))
            owners=np.zeros((9,9),dtype='<u4');owners[3:6,3:6]=77
            directory=Path(directory)/'owners';directory.mkdir();owner_path=directory/'owner.u32';owner_path.write_bytes(owners.tobytes())
            digest=lambda f:hashlib.sha256(f.read_bytes()).hexdigest()
            report={'sampleSHA256':digest(path),'siteMetadataSHA256':digest(path.with_suffix('.json')),
                'worldFingerprint':'a'*64,'size':9,'ownerSHA256':digest(owner_path),'waterManifestSHA256':'b'*64}
            (directory/'report.json').write_text(json.dumps(report))
            owned,_=load_game_grid(path,owner_directory=directory)
            self.assertEqual(owned.lake_owner_namespace,'b'*64)
            self.assertTrue(np.all(owned.lake_owner[owned.lake]==77))
            owner_path.write_bytes(bytes(owners.nbytes))
            with self.assertRaisesRegex(ValueError,'does not match'):
                load_game_grid(path,owner_directory=directory)
            data[1,1,0]=-60.
            path.write_bytes(data.tobytes())
            with self.assertRaisesRegex(ValueError,'dry terrain conflicts'):
                load_game_grid(path)

    def test_bad_sample_size_is_rejected(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "site.f32"
            path.write_bytes(b"\0" * 4)
            path.with_suffix(".json").write_text(json.dumps({"size": 9, "spacing": 16, "seaLevel": 0}))
            with self.assertRaisesRegex(ValueError, "sample size"):
                load_game_grid(path)

    def test_fractional_sea_floor_stays_dry_at_gpu_precision(self):
        with TemporaryDirectory() as directory:
            path=Path(directory)/'site.f32';data=np.zeros((5,5,13),dtype='<f4')
            sea=np.float32(.1);dry=np.nextafter(sea,np.float32(np.inf))
            data[...,0:2]=1.;data[...,2]=-1e9;data[...,3]=9.;data[...,4]=-1.;data[...,9]=1.
            data[2,2,0:2]=dry
            path.write_bytes(data.tobytes())
            path.with_suffix('.json').write_text(json.dumps({'size':5,'spacing':16,'seaLevel':.1}))
            grid,_=load_game_grid(path)
            output=grid.base.copy();output[2,2]=-1;grid.constrain(output)
            self.assertGreater(float(np.float32(output[2,2])),float(sea))
            data[2,2,0]=sea;data[2,2,1]=dry;data[2,2,2]=100.;data[2,2,3]=1.1;data[2,2,4]=0.
            path.write_bytes(data.tobytes())
            blended,_=load_game_grid(path)
            self.assertLess(blended.base[2,2],float(dry))
            output=blended.base.copy();output[2,2]=-1;blended.constrain(output)
            self.assertEqual(output[2,2],blended.base[2,2])
            self.assertGreater(float(np.float32(output[2,2])),float(sea))


if __name__ == "__main__":
    unittest.main()
