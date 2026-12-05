import unittest

import numpy as np

from lakeCatchmentControl import downhill_destinations


class CatchmentControlTests(unittest.TestCase):
    def test_downhill_land_reaches_only_explicit_terminal(self):
        h=np.full((7,7),20.);target=np.zeros(h.shape,dtype=bool);water=target.copy()
        h[3,3]=0;target[3,3]=True;water[3,3]=True
        h[3,4]=2;h[3,5]=4
        h[1,1]=1
        destination,receiver=downhill_destinations(h,target,water,1)
        self.assertEqual(destination[3,4],1)
        self.assertEqual(destination[3,5],1)
        self.assertEqual(destination[1,1],4)
        self.assertEqual(destination[0,0],3)
        self.assertEqual(receiver[3,3],-1)

    def test_waterless_flat_has_unresolved_interior_and_no_invented_water(self):
        h=np.ones((5,5));wet=np.zeros(h.shape,dtype=bool)
        destination,receiver=downhill_destinations(h,wet,wet,2)
        self.assertTrue(np.all(destination[1:-1,1:-1]==4))
        self.assertTrue(np.all(receiver==-1))
        self.assertFalse(np.any(destination==1))


if __name__=='__main__':unittest.main()
