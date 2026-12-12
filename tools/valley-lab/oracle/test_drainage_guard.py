import unittest

import numpy as np

from drainage_guard import preserve_drainage
from stochastic_flow import StochasticFlow
from teacher_grid import LAKE,TeacherGrid
from topology_guard import preserve_d8_order


class DrainageGuardTests(unittest.TestCase):
    def test_existing_paths_and_water_survive_large_changes(self):
        rng=np.random.default_rng(42);h=rng.uniform(100,300,(23,25));kind=np.zeros(h.shape,dtype=np.uint8)
        kind[10:13,10:13]=LAKE;h[kind==LAKE]=0
        grid=TeacherGrid(h,16,water_kind=kind,water_level=50,max_cut=30,max_fill=30)
        flow=StochasticFlow(grid,0,0);flow.height=h.astype('f4').astype(float);flow.route()
        edges=flow.receiver.reshape(h.shape);source=np.flatnonzero((edges.ravel()>=0)&grid.active.ravel())
        result=preserve_drainage(grid,h+rng.normal(0,100,h.shape),edges,max_change_m=30)
        surface=np.where(grid.water,grid.level,result).astype('f4').ravel()
        reference=np.where(grid.water,grid.level,flow.height).astype('f4').ravel()
        original_drop=reference[source].astype(float)-reference[edges.ravel()[source]].astype(float)
        after_drop=surface[source].astype(float)-surface[edges.ravel()[source]].astype(float)
        self.assertTrue(np.all(after_drop>=.25*original_drop))
        self.assertTrue(np.all(np.abs(result-h)<=30+1e-10))
        np.testing.assert_array_equal(result[grid.water],h[grid.water])
        newer=StochasticFlow(grid,0,0);newer.height=result.astype('f4').astype(float);newer.route()
        previous=(flow.receiver<0)&grid.active.ravel();now=(newer.receiver<0)&grid.active.ravel()
        self.assertFalse(np.any(now&~previous))

    def test_single_path_guard_allows_more_change_than_all_order_guard(self):
        y,x=np.mgrid[:13,:13];h=(100.+10*x+24*y).astype(float);grid=TeacherGrid(h,16,max_cut=30,max_fill=30)
        flow=StochasticFlow(grid,0,0);flow.route();proposal=h.copy();proposal[6,6]+=20
        single=preserve_drainage(grid,proposal,flow.receiver.reshape(h.shape),max_change_m=30)
        all_edges=preserve_d8_order(grid,proposal)
        self.assertGreater(single[6,6]-h[6,6],all_edges[6,6]-h[6,6])

    def test_missing_or_uphill_receivers_are_rejected(self):
        y,x=np.mgrid[:7,:7];h=100.+x+y;grid=TeacherGrid(h,16)
        edges=np.full(h.shape,-1,dtype=int)
        with self.assertRaisesRegex(ValueError,'omits'):
            preserve_drainage(grid,h,edges,max_change_m=10)
        flow=StochasticFlow(grid,0,0);flow.route();edges=flow.receiver.reshape(h.shape).copy()
        edges[3,3]=3*7+4
        with self.assertRaisesRegex(ValueError,'must descend'):
            preserve_drainage(grid,h,edges,max_change_m=10)


if __name__=='__main__':unittest.main()
