import sys
from pathlib import Path
import unittest

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parent/'experiments'))
from real_dem_prior import features,fit,rotated_prediction


class RealDemPriorTests(unittest.TestCase):
    def test_flat_terrain_remains_flat_and_output_rotates_with_input(self):
        rng=np.random.default_rng(42);h=rng.normal(size=(27,31))*10
        wet=np.zeros(h.shape,dtype=bool);_,x=features(h,wet)
        model=fit([(x.reshape(-1,x.shape[-1]),h.ravel())],hidden=12)
        flat=rotated_prediction(model,np.full(h.shape,150.),wet)
        np.testing.assert_array_equal(flat,np.zeros(h.shape))
        result=rotated_prediction(model,h,wet)
        turned=rotated_prediction(model,np.rot90(h),np.rot90(wet))
        np.testing.assert_allclose(np.rot90(result),turned,atol=1e-12,rtol=0)

    def test_lake_bed_depth_does_not_change_nearby_land_features(self):
        h=np.full((31,31),100.);wet=np.zeros(h.shape,dtype=bool);wet[10:21,10:21]=True
        deep=h.copy();deep[wet]=-10000.
        _,a=features(h,wet);_,b=features(deep,wet)
        np.testing.assert_allclose(a[~wet],b[~wet],atol=1e-8,rtol=0)


if __name__=='__main__':unittest.main()
