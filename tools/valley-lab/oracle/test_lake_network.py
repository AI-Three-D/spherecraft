import unittest

from lake_network import LakeNode, advance_lakes
from lake_storage import LakeStorage


def lake(bottom=0, outlet=False):
    options={'outlet_stages_m':[bottom+5,bottom+10],
             'outlet_flows_m3_per_year':[0,10]} if outlet else {}
    return LakeStorage([bottom,bottom+10],[0,100],[10,10],**options)


class LakeNetworkTests(unittest.TestCase):
    def test_upstream_water_reaches_explicit_downstream_lake_and_balances(self):
        high,low=lake(100,True),lake()
        result=advance_lakes({1:LakeNode(high,80,inflow_m3_per_year=10,receiver=2),2:LakeNode(low,20)},1)
        upstream=result.lakes[1];downstream=result.lakes[2]
        self.assertAlmostEqual(upstream.outflow_m3,20/3)
        self.assertAlmostEqual(downstream.volume_m3,20+upstream.outflow_m3)
        self.assertEqual(result.external_outflow_m3,0)
        self.assertAlmostEqual(result.residual_m3,0)

    def test_explicit_external_outflow_and_closed_lake(self):
        nodes={1:LakeNode(lake(100,True),80,receiver=0,external_stage_m=0),2:LakeNode(lake(),30)}
        result=advance_lakes(nodes,1)
        self.assertGreater(result.external_outflow_m3,0)
        self.assertEqual(result.lakes[2].outflow_m3,0)
        self.assertAlmostEqual(result.residual_m3,0)

    def test_invalid_or_unverified_connections_are_rejected(self):
        with self.assertRaisesRegex(ValueError,'explicit'):
            advance_lakes({1:LakeNode(lake(100,True),80)},1)
        with self.assertRaisesRegex(ValueError,'finite stage'):
            advance_lakes({1:LakeNode(lake(100,True),80,receiver=0)},1)
        with self.assertRaisesRegex(ValueError,'cycle'):
            advance_lakes({1:LakeNode(lake(100,True),80,receiver=2),2:LakeNode(lake(100,True),80,receiver=1)},1)
        with self.assertRaisesRegex(ValueError,'downhill'):
            advance_lakes({1:LakeNode(lake(100,True),80,receiver=2),2:LakeNode(lake(100),90)},1)
        with self.assertRaisesRegex(ValueError,'downhill'):
            advance_lakes({1:LakeNode(lake(100,True),80,receiver=0,external_stage_m=109)},1)

    def test_incomplete_network_does_not_mutate_inputs(self):
        high,low=lake(100,True),lake()
        nodes={1:LakeNode(high,80,receiver=2),2:LakeNode(low,99)}
        with self.assertRaisesRegex(ValueError,'capacity'):advance_lakes(nodes,1)
        self.assertEqual(nodes[1].volume_m3,80)
        self.assertEqual(nodes[2].volume_m3,99)

    def test_multiple_upstreams_are_counted_once(self):
        high,low=lake(100,True),lake()
        nodes={1:LakeNode(high,80,receiver=3),2:LakeNode(high,70,receiver=3),3:LakeNode(low,10)}
        result=advance_lakes(nodes,1)
        upstream=result.lakes[1].outflow_m3+result.lakes[2].outflow_m3
        self.assertAlmostEqual(result.lakes[3].volume_m3,10+upstream)
        self.assertAlmostEqual(result.residual_m3,0)
        self.assertEqual(result.external_outflow_m3,0)


if __name__=='__main__':unittest.main()
