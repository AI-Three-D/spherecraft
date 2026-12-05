import unittest
import numpy as np
from fine_water_guard import constrain_fine,graded_fine_guard,guarded_tile


class FineWaterGuardTests(unittest.TestCase):
    def test_preserves_existing_wet_bed_and_dry_floor_without_raising_input(self):
        before=np.array([[5.,-2.,.02,4.]])
        after=np.array([[-2.,-3.,-4.,-1.]])
        wet=np.array([[False,True,False,False]])
        floor=np.array([[.04,99.,.04,np.nan]])
        result=constrain_fine(before,after,wet,floor)
        np.testing.assert_array_equal(result,[[.04,-2.,.02,-1.]])
        np.testing.assert_array_equal(after,[[-2.,-3.,-4.,-1.]])

    def test_rejects_bad_shapes_nonfinite_heights_and_infinite_floors(self):
        h=np.zeros((2,2));wet=np.zeros((2,2),dtype=bool)
        with self.assertRaisesRegex(ValueError,'matching'):
            constrain_fine(h,h,wet,np.zeros((2,3)))
        with self.assertRaisesRegex(ValueError,'finite'):
            constrain_fine(h,np.full((2,2),np.nan),wet,h)
        with self.assertRaisesRegex(ValueError,'floors'):
            constrain_fine(h,h,wet,np.full((2,2),np.inf))
        with self.assertRaisesRegex(ValueError,'boolean'):
            constrain_fine(h,h,np.zeros((2,2)),h)

    def test_graded_guard_spreads_a_floor_without_raising_above_the_input(self):
        before=np.full((1,21),20.);after=np.zeros((1,21));wet=np.zeros((1,21),dtype=bool)
        floor=np.full((1,21),np.nan);floor[0,10]=10.
        result,info=graded_fine_guard(before,after,wet,floor,1.,max_correction_grade=1.,strict=True)
        self.assertEqual(result[0,10],10.)
        np.testing.assert_array_equal(result[0,5:16],np.array([5,6,7,8,9,10,9,8,7,6,5]))
        self.assertTrue(np.all(result<=before))
        self.assertEqual(info['unresolvedCorrectionEdges'],0)
        self.assertEqual(info['supportM'],10.)

    def test_graded_guard_reports_an_impossible_fixed_water_transition(self):
        before=np.array([[20.,0.,20.]]);after=np.array([[0.,-5.,0.]])
        wet=np.array([[False,True,False]]);floor=np.array([[10.,np.nan,10.]])
        result,info=graded_fine_guard(before,after,wet,floor,1.,max_correction_grade=1.)
        np.testing.assert_array_equal(result,[[10.,0.,10.]])
        self.assertGreater(info['unresolvedCorrectionEdges'],0)
        with self.assertRaisesRegex(ValueError,'fixed water'):
            graded_fine_guard(before,after,wet,floor,1.,max_correction_grade=1.,strict=True)

    def test_graded_guard_fades_uplift_toward_a_fixed_water_bed(self):
        before=np.array([[20.,0.,20.]]);after=np.array([[21.,1.,21.]])
        wet=np.array([[False,True,False]]);floor=np.full((1,3),np.nan)
        result,info=graded_fine_guard(before,after,wet,floor,1.,max_correction_grade=.2,strict=True)
        np.testing.assert_allclose(result,[[20.2,0.,20.2]],atol=1e-12,rtol=0)
        self.assertEqual(info['unresolvedCorrectionEdges'],0)
        self.assertAlmostEqual(info['supportM'],5.)

    def test_graded_guard_respects_bounds_across_varied_terrain(self):
        rng=np.random.default_rng(814)
        for _ in range(20):
            before=rng.normal(50.,30.,(8,11));after=before+rng.normal(0.,6.,before.shape)
            wet=rng.random(before.shape)<.2;floor=before+rng.normal(0.,4.,before.shape)
            floor[rng.random(before.shape)<.3]=np.nan
            result,_=graded_fine_guard(before,after,wet,floor,4.,max_correction_grade=.5)
            np.testing.assert_array_equal(result[wet],before[wet])
            self.assertTrue(np.all(result>=np.minimum(before,after)-1e-10))
            self.assertTrue(np.all(result<=np.maximum(before,after)+1e-10))
            constrained=(~wet)&np.isfinite(floor)
            self.assertTrue(np.all(result[constrained]>=np.minimum(before[constrained],floor[constrained])-1e-10))

    def test_independent_tiles_with_required_halo_agree_and_preserve_water(self):
        before=np.full((40,40),20.);after=np.full((40,40),16.)
        wet=np.zeros(before.shape,dtype=bool);wet[19:21,22]=True
        floor=np.full(before.shape,np.nan);floor[15:22,20]=19.
        left,li=guarded_tile(before,after,wet,floor,1.,(10,26,10,26),max_delta_m=4.,max_correction_grade=1.)
        right,ri=guarded_tile(before,after,wet,floor,1.,(10,26,18,34),max_delta_m=4.,max_correction_grade=1.)
        np.testing.assert_array_equal(left[:,8:],right[:,:8])
        np.testing.assert_array_equal(left[9:11,12],before[19:21,22])
        self.assertEqual(li['unresolvedCorrectionEdges'],0)
        self.assertEqual(ri['unresolvedCorrectionEdges'],0)

    def test_tile_rejects_missing_halo_and_false_delta_bound(self):
        h=np.full((20,20),10.);after=h-4;wet=np.zeros(h.shape,dtype=bool);floor=np.full(h.shape,np.nan)
        with self.assertRaisesRegex(ValueError,'exceeds'):
            guarded_tile(h,after,wet,floor,1.,(6,14,6,14),max_delta_m=3.,max_correction_grade=1.)
        with self.assertRaisesRegex(ValueError,'halo'):
            guarded_tile(h,after,wet,floor,1.,(2,18,2,18),max_delta_m=4.,max_correction_grade=1.)


if __name__=='__main__':unittest.main()
