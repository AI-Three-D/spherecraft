import unittest

import numpy as np

from teacher_grid import LAKE,TeacherGrid
from topology_guard import preserve_d8_order


class TopologyGuardTests(unittest.TestCase):
    def test_strong_proposals_preserve_all_neighbour_orderings_and_water(self):
        rng=np.random.default_rng(42);h=rng.uniform(-100,100,(19,23));kind=np.zeros(h.shape,dtype=np.uint8)
        kind[8:11,10:13]=LAKE;h[kind==LAKE]=-200.
        terrain=TeacherGrid(h,16,water_kind=kind,water_level=-150.,max_cut=10,max_fill=10)
        result=preserve_d8_order(terrain,h+rng.normal(0,100,h.shape))
        before=np.where(terrain.water,terrain.level,h).astype('f4')
        after=np.where(terrain.water,terrain.level,result).astype('f4')
        for dy in (-1,0,1):
            for dx in (-1,0,1):
                if not (dy or dx):continue
                src=np.s_[max(0,-dy):min(h.shape[0],h.shape[0]-dy),max(0,-dx):min(h.shape[1],h.shape[1]-dx)]
                dst=np.s_[max(0,dy):min(h.shape[0],h.shape[0]+dy),max(0,dx):min(h.shape[1],h.shape[1]+dx)]
                np.testing.assert_array_equal(np.sign(before[src]-before[dst]),np.sign(after[src]-after[dst]))
        np.testing.assert_array_equal(result[terrain.water],h[terrain.water])
        self.assertTrue(np.all(np.abs(result-h)<=10))

    def test_flat_land_is_unchanged_but_sloped_land_can_change(self):
        h=np.full((9,9),-30.);grid=TeacherGrid(h,16.)
        np.testing.assert_array_equal(preserve_d8_order(grid,h+20),h)
        y,x=np.mgrid[:9,:9];h=100.+x*10+y*24;grid=TeacherGrid(h,16.)
        result=preserve_d8_order(grid,h+20)
        self.assertGreater(result[4,4],h[4,4])
        self.assertLess(result[4,4]-h[4,4],2.51)

    def test_float32_ties_are_not_broken(self):
        h=np.full((5,5),100.);h[2,2]+=1e-7;grid=TeacherGrid(h,16.)
        result=preserve_d8_order(grid,h+100.)
        np.testing.assert_array_equal(result.astype('f4'),h.astype('f4'))


if __name__=='__main__':unittest.main()
