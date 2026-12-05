import unittest
import numpy as np
from sediment_flux import deliver_sediment


class SedimentFluxTests(unittest.TestCase):
    def river(self):
        h=np.full((5,7),20.)
        h[2,1:5]=[12.,11.,10.,2.]
        wet=np.zeros(h.shape,dtype=bool);wet[2,4]=True
        level=np.full(h.shape,np.nan);level[2,4]=3.
        active=np.ones(h.shape,dtype=bool);active[[0,-1],:]=False;active[:,[0,-1]]=False;active[wet]=False
        receivers=np.full(h.shape,-1,dtype=int)
        receivers[2,1:4]=2*7+np.arange(2,5)
        return h,wet,level,active,receivers

    def test_deposition_and_water_terminal_conserve_supplied_sediment(self):
        h,wet,level,active,receivers=self.river()
        supply=np.zeros(h.shape);supply[2,1]=300.
        q=np.zeros(h.shape);q[2,1:4]=2e5
        result=deliver_sediment(h,wet,level,active,receivers,q,supply,10.,1.,max_deposit_m=.5)
        self.assertAlmostEqual(result.deposited_m3.sum()+result.held_m3.sum()+result.exported_m3,300.)
        np.testing.assert_array_equal(result.height[wet],h[wet])
        self.assertGreater(result.deposited_m3.sum(),0.)
        self.assertGreater(result.exported_m3,0.)
        self.assertTrue(np.all(result.height>=h))
        self.assertEqual(result.height[2,3],h[2,3])  # immediate lake shore

    def test_closed_dry_sink_keeps_excess_inventory_without_new_water(self):
        h,wet,level,active,receivers=self.river()
        receivers[2,2]=-1
        supply=np.zeros(h.shape);supply[2,2]=100.
        result=deliver_sediment(h,wet,level,active,receivers,np.zeros_like(h),supply,10.,1.,max_deposit_m=.1)
        self.assertAlmostEqual(result.deposited_m3[2,2],10.)
        self.assertAlmostEqual(result.held_m3[2,2],90.)
        self.assertEqual(result.exported_m3,0.)
        np.testing.assert_array_equal(result.height[wet],h[wet])

    def test_fill_ceiling_retains_sediment_without_losing_mass(self):
        h,wet,level,active,receivers=self.river()
        receivers[2,2]=-1;supply=np.zeros(h.shape);supply[2,2]=100.
        ceiling=np.full(h.shape,np.inf);ceiling[2,2]=h[2,2]+.2
        result=deliver_sediment(h,wet,level,active,receivers,np.zeros_like(h),supply,10.,1.,
                                max_deposit_m=1.,height_ceiling=ceiling)
        self.assertAlmostEqual(result.height[2,2],ceiling[2,2])
        self.assertAlmostEqual(result.deposited_m3[2,2],20.)
        self.assertAlmostEqual(result.held_m3[2,2],80.)
        self.assertAlmostEqual(result.deposited_m3.sum()+result.held_m3.sum()+result.exported_m3,100.)
        ceiling[2,2]=h[2,2]-1.
        with self.assertRaisesRegex(ValueError,'height ceiling'):
            deliver_sediment(h,wet,level,active,receivers,np.zeros_like(h),supply,10.,1.,height_ceiling=ceiling)

    def test_bad_and_cyclic_graphs_reject_without_mutating_input(self):
        h,wet,level,active,receivers=self.river()
        before=h.copy();receivers[2,2]=2*7+1
        with self.assertRaisesRegex(ValueError,'cycle|descend'):
            deliver_sediment(h,wet,level,active,receivers,np.zeros_like(h),np.ones_like(h),10.,1.)
        np.testing.assert_array_equal(h,before)
        with self.assertRaisesRegex(ValueError,'nonnegative'):
            deliver_sediment(h,wet,level,active,receivers,np.zeros_like(h),-np.ones_like(h),10.,1.)

    def test_deposition_cannot_create_an_uphill_barrier(self):
        h,wet,level,active,receivers=self.river()
        supply=np.zeros(h.shape);supply[2,2]=10000.
        result=deliver_sediment(h,wet,level,active,receivers,np.zeros_like(h),supply,10.,1.,max_deposit_m=50.)
        self.assertLess(result.height[2,2],result.height[2,1])
        self.assertEqual(result.height[2,3],h[2,3])


if __name__=='__main__': unittest.main()
