import unittest
import numpy as np
from subcellWater import mark_downstream


class SubcellWaterTests(unittest.TestCase):
    def test_marks_shared_downstream_path_and_preserves_unrelated_branch(self):
        # 0 -> 2 -> 4 and 1 -> 2 -> 4, while 3 -> 5.
        graph=np.array([2,2,4,5,-1,-1],dtype=np.int32)
        before=graph.copy()
        np.testing.assert_array_equal(mark_downstream(graph,np.array([0],dtype=int)),
                                      [True,False,True,False,True,False])
        np.testing.assert_array_equal(mark_downstream(graph,np.array([0,1,0],dtype=int)),
                                      [True,True,True,False,True,False])
        np.testing.assert_array_equal(graph,before)

    def test_invalid_graph_and_downstream_cycle_fail_closed(self):
        with self.assertRaisesRegex(ValueError,'valid indices'):
            mark_downstream(np.array([2,-1],dtype=int),np.array([0]))
        with self.assertRaisesRegex(ValueError,'sources'):
            mark_downstream(np.array([-1],dtype=int),np.array([1]))
        with self.assertRaisesRegex(ValueError,'cycle'):
            mark_downstream(np.array([1,0],dtype=int),np.array([0]))


if __name__=='__main__':unittest.main()
