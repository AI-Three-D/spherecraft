import unittest

import numpy as np

from lateral_raster import lateral_cut
from teacher_grid import LAKE, TeacherGrid


class LateralRasterTests(unittest.TestCase):
    def setUp(self):
        self.height=np.full((7,7),100.);self.height[3,1]=30.;self.height[3,2]=20.
        self.height[4,2]=10.;self.height[3,3]=25.
        self.edges=np.full((7,7),-1,dtype=int);self.edges[3,1]=3*7+2;self.edges[3,2]=4*7+2
        self.q=np.zeros((7,7));self.q[3,1:3]=1e6
        self.options={'coefficient_per_year':.001,'reference_runoff_m_per_year':1.,
                      'minimum_area_m2':0.,'active_depth_m':2.,'max_cut_m':3.}

    def test_outer_bank_is_cut_and_removed_volume_is_accounted(self):
        terrain=TeacherGrid(self.height,10.)
        result=lateral_cut(terrain,self.height,self.edges,self.q,1.,**self.options)
        self.assertEqual(result.height[3,3],22.)
        self.assertEqual(result.removed_m3.sum(),300.)
        self.assertTrue(np.all(result.height<=self.height))
        self.assertTrue(np.array_equal(result.height[~terrain.active],self.height[~terrain.active]))
        self.assertEqual(self.height[3,3],25.)

    def test_floor_and_existing_water_are_never_cut(self):
        floor=np.full((7,7),np.nan);floor[3,3]=24.
        terrain=TeacherGrid(self.height,10.,dry_floor=floor)
        result=lateral_cut(terrain,self.height,self.edges,self.q,1.,**self.options)
        self.assertEqual(result.height[3,3],24.)
        kind=np.zeros((7,7),dtype=np.uint8);kind[3,3]=LAKE
        terrain=TeacherGrid(self.height,10.,water_kind=kind,water_level=30.)
        result=lateral_cut(terrain,self.height,self.edges,self.q,1.,**self.options)
        self.assertEqual(result.height[3,3],25.)
        self.assertEqual(result.removed_m3.sum(),0.)

    def test_zero_rate_and_nondescending_routes(self):
        terrain=TeacherGrid(self.height,10.)
        options={**self.options,'coefficient_per_year':0.}
        result=lateral_cut(terrain,self.height,self.edges,self.q,1.,**options)
        np.testing.assert_array_equal(result.height,self.height)
        edges=self.edges.copy();edges[3,2]=3*7+3
        with self.assertRaisesRegex(ValueError,'must descend'):
            lateral_cut(terrain,self.height,edges,self.q,1.,**self.options)

    def test_flat_waterless_terrain_cannot_acquire_a_bend_or_water(self):
        h=np.zeros((7,7));terrain=TeacherGrid(h,10.)
        result=lateral_cut(terrain,h,np.full(h.shape,-1,dtype=int),np.full(h.shape,1e6),1.,**self.options)
        np.testing.assert_array_equal(result.height,h)
        self.assertEqual(result.removed_m3.sum(),0.)
        self.assertFalse(terrain.water.any())


if __name__=='__main__':unittest.main()
