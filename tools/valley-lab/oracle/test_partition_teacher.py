import unittest

import numpy as np

from partition_teacher import make_child
from stochastic_flow import StochasticFlow
from teacher_grid import LAKE, RIVER, TeacherGrid


class PartitionTeacherTests(unittest.TestCase):
    def test_child_preserves_connected_water_and_parent_discharge(self):
        shape = (9, 11)
        height = np.full(shape, 100.)
        kind = np.zeros(shape, dtype=np.uint8)
        kind[4, :9] = RIVER
        kind[4, 3:5] = LAKE
        height[4, :9] = 5.
        graph = np.full(shape, -1, dtype=np.int64)
        graph[4, 1:9] = 4*shape[1] + np.arange(8)
        graph[5, 5] = 4*shape[1] + 5
        river = np.where(kind == RIVER, graph, -1)
        lake = np.where(kind == LAKE, graph, -1)
        incoming = np.zeros(shape)
        incoming[4, 8] = 23.
        incoming[5, 5] = 7.
        owners=np.zeros(shape,dtype=np.uint32);owners[kind==LAKE]=17
        parent = TeacherGrid(height, 64., water_kind=kind, water_level=10.,
                             river_receivers=river, lake_receivers=lake, inflow=incoming,max_cut=3.,max_fill=2.,
                             lake_owner=owners,lake_owner_namespace='a'*64)
        parent.meta = {'originSouthEastM': [1000., -2000.]}
        parent_process = StochasticFlow(parent, 0., 0., flow_receivers=graph,allow_unbudgeted_lake_routes=True)
        parent_process.route()
        with self.assertRaisesRegex(ValueError,'unbudgeted lake'):
            make_child(parent, graph, (2, 7, 2, 7))
        child, handoff = make_child(parent, graph, (2, 7, 2, 7),allow_unbudgeted_lake_routes=True)
        child_process = StochasticFlow(child, 0., 0., flow_receivers=handoff.receivers,allow_unbudgeted_lake_routes=True)
        child_process.route()
        np.testing.assert_array_equal(child_process.discharge.reshape(child.base.shape),
                                      parent_process.discharge.reshape(shape)[2:7, 2:7])
        np.testing.assert_array_equal(child.water_kind, kind[2:7, 2:7])
        self.assertEqual(child.max_change_m,3.)
        np.testing.assert_array_equal(child.lake_owner,owners[2:7,2:7])
        self.assertEqual(child.lake_owner_namespace,'a'*64)
        self.assertEqual(child.meta['originSouthEastM'], [1000., -2064.])
        self.assertEqual(handoff.parent_inflow[2, 4], 23.)
        child_process.advance(500.)
        np.testing.assert_array_equal(child.finish(child_process.height).height, height[2:7, 2:7])

    def test_invalid_parent_flow_is_not_exported(self):
        parent = TeacherGrid(np.zeros((7, 7)), 64.)
        graph = np.full(parent.base.shape, -1, dtype=int)
        graph[3, 3] = 3*7 + 4
        with self.assertRaisesRegex(ValueError, 'not downhill'):
            make_child(parent, graph, (1, 6, 1, 6))


if __name__ == '__main__':
    unittest.main()
