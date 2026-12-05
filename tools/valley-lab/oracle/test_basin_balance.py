import unittest
import numpy as np
from basin_balance import propose_basins


class BasinBalanceTests(unittest.TestCase):
    def basin(self):
        h=np.full((7,7),10.)
        h[2:5,2:5]=0.
        h[0,3]=0.
        outlets=np.zeros(h.shape,dtype=bool);outlets[0,3]=True
        return h,outlets

    def test_no_runoff_does_not_invent_visible_or_proposed_water(self):
        h,outlets=self.basin()
        result=propose_basins(h,1.,0.,1.,outlets=outlets)
        self.assertFalse(result['water_mask'].any())
        self.assertEqual(len(result['basins']),1)
        basin=result['basins'][0]
        self.assertEqual(basin['state'],'terminal')
        self.assertIsNone(basin['estimatedStageM'])
        self.assertEqual(basin['outflowM3PerYear'],0.)

    def test_climate_controls_terminal_and_overflow_without_a_new_water_mask(self):
        h,outlets=self.basin()
        flow=np.zeros(h.shape);flow[3,3]=2.
        terminal=propose_basins(h,1.,0.,1.,outlets=outlets,inflow=flow)
        b=terminal['basins'][0]
        self.assertEqual(b['state'],'terminal')
        self.assertEqual(b['estimatedWetCells'],0)
        self.assertEqual(b['unresolvedFlatBandCells'],9)
        self.assertAlmostEqual(b['unresolvedFlatBandFraction'],2/9)
        flow[3,3]=20.
        overflow=propose_basins(h,1.,0.,1.,outlets=outlets,inflow=flow)
        b=overflow['basins'][0]
        self.assertEqual(b['state'],'overflow')
        self.assertAlmostEqual(b['outflowM3PerYear'],11.)
        self.assertAlmostEqual(overflow['node_discharge'][3],11.)
        self.assertFalse(overflow['water_mask'].any())

    def test_supplied_lake_is_preserved_and_terminates_routing(self):
        h,outlets=self.basin()
        wet=np.zeros(h.shape,dtype=bool);wet[0,3]=True
        levels=np.full(h.shape,np.nan);levels[0,3]=1.
        incoming=np.zeros(h.shape);incoming[3,3]=20.
        result=propose_basins(h,1.,0.,1.,water=wet,water_level=levels,inflow=incoming)
        np.testing.assert_array_equal(result['water_mask'],wet)
        np.testing.assert_array_equal(result['water_level'][wet],levels[wet])
        self.assertEqual(result['node_receiver'][3],-1)
        self.assertAlmostEqual(result['node_discharge'][3],11.)
        self.assertEqual(h[0,3],0.)

    def test_bad_inputs_reject_instead_of_guessing(self):
        h,outlets=self.basin()
        with self.assertRaisesRegex(ValueError,'nonnegative'):
            propose_basins(h,1.,-1.,0.,outlets=outlets)
        wet=np.zeros(h.shape,dtype=bool);wet[3,3]=True
        with self.assertRaisesRegex(ValueError,'stage'):
            propose_basins(h,1.,0.,0.,water=wet)

    def test_closed_flat_retains_unresolved_runoff_without_inventing_water(self):
        h=np.zeros((5,5));result=propose_basins(h,2.,.5,1.)
        self.assertFalse(result['water_mask'].any())
        closed=result['closed_boundary']
        self.assertEqual(closed['state'],'unresolved')
        self.assertEqual(closed['rootCell'],0)
        self.assertAlmostEqual(closed['routedInflowM3PerYear'],50.)
        h,outlets=self.basin()
        self.assertIsNone(propose_basins(h,1.,0.,1.,outlets=outlets)['closed_boundary'])


if __name__=='__main__':unittest.main()
