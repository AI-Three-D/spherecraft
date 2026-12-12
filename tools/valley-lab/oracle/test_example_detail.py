import sys
from pathlib import Path
from types import SimpleNamespace
import unittest

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parent/'experiments'))
from example_detail import quilt,spherical_detail


class ExampleDetailTests(unittest.TestCase):
    def setUp(self):
        rng=np.random.default_rng(42);self.patches=[rng.normal(size=(129,129)) for _ in range(3)]

    def test_quilt_is_deterministic_and_continuous_across_a_tile_boundary(self):
        x=np.array([96*64-1e-5,96*64,96*64+1e-5]);y=np.full(x.shape,123.)
        a=quilt(x,y,self.patches);b=quilt(x,y,self.patches)
        np.testing.assert_array_equal(a,b)
        self.assertLess(float(np.max(np.abs(np.diff(a)))),1e-4)

    def test_overlapping_spherical_windows_use_the_same_world_positions(self):
        grid=SimpleNamespace(base=np.zeros((33,33)),dx=64.)
        common={'lat':-7.9,'lon':160.4,'radius':131072.}
        a=spherical_detail(grid,common,self.patches)
        b=spherical_detail(grid,{**common,'originSouthEastM':[0.,8*64.]},self.patches)
        np.testing.assert_allclose(a[:,8:],b[:,:-8],atol=1e-12,rtol=0)


if __name__=='__main__':unittest.main()
