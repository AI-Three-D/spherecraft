import unittest
import numpy as np
from audit_fine_water import audit


class FineWaterAuditTests(unittest.TestCase):
    def test_detects_new_lake_and_sea_and_preserves_owned_wet_beds(self):
        authored=np.array([[5.,-1.,2.,4.]])
        before=authored.copy();after=np.array([[-2.,-3.,.5,4.]])
        level=np.array([[10.,10.,1.,10.]])
        rel=np.array([[2.,2.,.5,2.]])
        owner=np.array([[-1.,-1.,3.,-1.]])
        counts,added=audit(before,after,authored,level,rel,owner,0.)
        self.assertEqual(counts['addedSeaSamples'],1)
        self.assertEqual(counts['addedLakeSamples'],1)
        self.assertEqual(counts['originalWetBedChangedSamples'],0)
        np.testing.assert_array_equal(added,[[True,False,True,False]])

    def test_input_water_disagreement_is_not_called_teacher_created(self):
        authored=np.array([[2.]])
        counts,_=audit(np.array([[-1.]]),np.array([[-2.]]),authored,np.array([[0.]]),np.array([[2.]]),np.array([[-1.]]),0.)
        self.assertEqual(counts['inputWaterDisagreementSamples'],1)
        self.assertEqual(counts['addedWetSamples'],0)


if __name__=='__main__':unittest.main()
