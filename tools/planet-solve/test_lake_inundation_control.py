import unittest

import numpy as np

from lakeInundationControl import connectivity_threshold


class InundationControlTests(unittest.TestCase):
    def test_low_basin_behind_sill_is_not_reachable_until_the_sill(self):
        h=np.full((5,7),10.);h[2,1]=0;h[2,2]=3;h[2,3:6]=1
        target=np.zeros(h.shape,dtype=bool);target[2,1]=True
        threshold=connectivity_threshold(h,target,np.zeros_like(target),2)
        self.assertEqual(threshold[2,1],2)
        self.assertEqual(threshold[2,2],3)
        self.assertEqual(threshold[2,5],3)
        self.assertEqual(threshold[0,0],10)

    def test_other_water_is_an_opaque_boundary(self):
        h=np.full((3,5),10.);h[1,:]=0
        target=np.zeros(h.shape,dtype=bool);target[1,0]=True
        other=np.zeros(h.shape,dtype=bool);other[1,2]=True
        threshold=connectivity_threshold(h,target,other,1)
        self.assertTrue(np.isinf(threshold[1,2]))
        self.assertEqual(threshold[1,4],10)


if __name__=='__main__':unittest.main()
