import unittest

import numpy as np

from lake_storage import LakeStorage, SampledLakeStorage


class LakeStorageTests(unittest.TestCase):
    def test_closed_lake_stores_inflow_and_never_invents_an_outlet(self):
        lake=LakeStorage([0,10],[0,100],[10,10])
        step=lake.step(30,2,inflow_m3_per_year=4,precipitation_m_per_year=.5,evaporation_m_per_year=.2)
        self.assertAlmostEqual(step.volume_m3,44)
        self.assertEqual(step.outflow_m3,0)
        self.assertAlmostEqual(step.residual_m3,0)
        with self.assertRaisesRegex(ValueError,'capacity'):
            lake.step(99,1,inflow_m3_per_year=2)

    def test_evaporation_cannot_remove_more_water_than_is_available(self):
        lake=LakeStorage([0,10],[0,100],[10,10])
        step=lake.step(4,1,inflow_m3_per_year=1,evaporation_m_per_year=2)
        self.assertEqual(step.volume_m3,0)
        self.assertEqual(step.evaporation_m3,5)
        self.assertEqual(step.unmet_evaporation_m3,15)
        self.assertEqual(step.outflow_m3,0)

    def test_explicit_outlet_releases_only_above_its_sill_and_balances(self):
        lake=LakeStorage([0,5,10],[0,62.5,150],[10,15,20],
                         outlet_stages_m=[5,10],outlet_flows_m3_per_year=[0,20])
        dry=lake.step(40,1,inflow_m3_per_year=5)
        self.assertEqual(dry.outflow_m3,0)
        step=lake.step(80,2,inflow_m3_per_year=10)
        self.assertAlmostEqual(step.volume_m3+step.outflow_m3,100)
        self.assertGreater(step.outflow_m3,0)
        self.assertAlmostEqual(step.residual_m3,0)
        self.assertAlmostEqual(step.outflow_m3/2,(step.stage_m-5)*4)
        with self.assertRaisesRegex(ValueError,'capacity'):
            lake.step(150,1,inflow_m3_per_year=21)

    def test_curve_inputs_are_copied_and_invalid_or_incomplete_outlets_rejected(self):
        stages=np.array([0.,10.]);lake=LakeStorage(stages,[0,100],[0,20]);stages[0]=-100
        self.assertEqual(lake.stage[0],0)
        with self.assertRaises(ValueError):lake.stage[0]=1
        with self.assertRaises(ValueError):LakeStorage([0,10],[0,100],[0,20],outlet_stages_m=[5,10])
        with self.assertRaises(ValueError):LakeStorage([0,10],[0,100],[0,20],outlet_stages_m=[5,9],outlet_flows_m3_per_year=[0,1])
        with self.assertRaises(ValueError):LakeStorage([0,10],[0,100],[0,20],outlet_stages_m=[5,10],outlet_flows_m3_per_year=[1,2])
        with self.assertRaises(ValueError):LakeStorage([0,10],[0,100],[20,10])
        with self.assertRaisesRegex(ValueError,'integrate'):LakeStorage([0,10],[0,50],[0,20])
        with self.assertRaises(ValueError):lake.step(1,1,inflow_m3_per_year=-1)

    def test_random_steps_conserve_and_obey_rating(self):
        rng=np.random.default_rng(42)
        lake=LakeStorage([0,2,7,10],[0,15,115,235],[5,10,30,50],
                         outlet_stages_m=[3,6,10],outlet_flows_m3_per_year=[0,3,20])
        for _ in range(1000):
            start=rng.uniform(0,200);years=rng.uniform(.01,2);incoming=rng.uniform(0,10)
            step=lake.step(start,years,inflow_m3_per_year=incoming,
                           precipitation_m_per_year=.02,evaporation_m_per_year=.04)
            expected=np.interp(step.stage_m,lake.outlet_stage,lake.outlet_flow,left=0)*years
            self.assertAlmostEqual(step.outflow_m3,expected,places=10)
            self.assertAlmostEqual(step.residual_m3,0,places=10)
            self.assertGreaterEqual(step.volume_m3,0)
            self.assertGreaterEqual(step.outflow_m3,0)

    def test_climate_exchange_converges_as_the_step_is_refined(self):
        lake=LakeStorage([0,10],[0,100],[0,20])
        def integrate(count):
            volume=100.
            for _ in range(count):volume=lake.step(volume,1/count,evaporation_m_per_year=.1).volume_m3
            return volume
        exact=9.9**2
        self.assertLess(abs(integrate(100)-exact),abs(integrate(10)-exact))
        self.assertLess(abs(integrate(100)-exact),.001)

    def test_surveyed_columns_have_exact_discrete_area_and_volume(self):
        lake=SampledLakeStorage([2,0],[1,1],4)
        self.assertEqual(lake.volume[-1],6)
        for volume,stage in [(0,0),(1,1),(2,2),(4,3),(6,4)]:
            self.assertAlmostEqual(lake.stage_at_volume(volume),stage)
        self.assertEqual(lake.area_at_stage(0),0)
        self.assertEqual(lake.area_at_stage(2),1)
        self.assertEqual(lake.area_at_stage(3),2)
        self.assertEqual(lake.area_at_stage(4),2)
        step=lake.step(4,1,evaporation_m_per_year=.5)
        self.assertEqual(step.volume_m3,3)
        self.assertEqual(step.outflow_m3,0)
        with self.assertRaisesRegex(ValueError,'capacity'):lake.step(6,1,inflow_m3_per_year=1)
        with self.assertRaises(ValueError):SampledLakeStorage([0,2],[1,1],2)


if __name__=='__main__':unittest.main()
