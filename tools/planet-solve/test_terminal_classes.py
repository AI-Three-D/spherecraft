import unittest

import numpy as np

from terminalClasses import terminal_classes


class TerminalClassesTests(unittest.TestCase):
    def test_labels_every_path_by_its_explicit_terminal(self):
        graph=np.array([1,2,-1,4,-1,6,-1],dtype=np.int32)
        kind=np.array([0,0,0,0,1,0,2],dtype=np.uint8)
        np.testing.assert_array_equal(terminal_classes(graph,kind),[0,0,0,1,1,2,2])

    def test_cycles_and_wet_outlets_are_rejected(self):
        for graph in ([1,0], [1,2,0], [0]):
            with self.assertRaisesRegex(ValueError,'cycle'):
                terminal_classes(np.array(graph,dtype=np.int32),np.zeros(len(graph),dtype=np.uint8))
        with self.assertRaisesRegex(ValueError,'wet nodes'):
            terminal_classes(np.array([1,-1],dtype=np.int32),np.array([1,2],dtype=np.uint8))


if __name__=='__main__':unittest.main()
