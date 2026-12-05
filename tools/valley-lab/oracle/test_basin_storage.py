import unittest

import numpy as np

from basin_storage import BasinStorage


class BasinStorageTests(unittest.TestCase):
    def setUp(self):
        self.bed=np.full((5,7),10.);self.bed[2,1]=0.;self.bed[2,2]=3.;self.bed[2,3]=1.
        self.target=np.zeros(self.bed.shape,dtype=bool);self.target[2,1]=True
        self.threshold=np.full(self.bed.shape,np.inf);self.threshold[2,1]=1.;self.threshold[2,2:4]=3.
        self.blocked=np.zeros(self.bed.shape,dtype=bool)

    def test_secondary_depression_fills_before_source_level_rises(self):
        storage=BasinStorage(self.bed,1,self.threshold,self.target,1,4,blocked_water=self.blocked)
        self.assertAlmostEqual(storage.state(1).stage_m,1)
        self.assertAlmostEqual(storage.state(3).stage_m,3)
        partial=storage.state(4)
        self.assertEqual(partial.stage_m,3)
        self.assertTrue(partial.partial_secondary_basin)
        bounds=storage.secondary_area_bounds(4)
        self.assertAlmostEqual(bounds.minimum_m2,1.5)
        self.assertAlmostEqual(bounds.maximum_m2,2.)
        time=storage.secondary_fill_time_bounds(4,inflow_m3_per_year=3,evaporation_m_per_year=1)
        self.assertEqual(time.minimum_net_rate_m3_per_year,1)
        self.assertEqual(time.maximum_net_rate_m3_per_year,2)
        self.assertEqual(time.earliest_years,.5)
        self.assertEqual(time.latest_years,1.)
        uncertain=storage.secondary_fill_time_bounds(4,inflow_m3_per_year=1.5,evaporation_m_per_year=1)
        self.assertEqual(uncertain.earliest_years,2.)
        self.assertIsNone(uncertain.latest_years)
        whole=storage.time_to_volume_bounds(1,5,inflow_m3_per_year=3,evaporation_m_per_year=1)
        self.assertEqual((whole.earliest_years,whole.latest_years),(2.,3.))
        no_climate=storage.time_to_volume_bounds(1,8,inflow_m3_per_year=1)
        self.assertEqual((no_climate.earliest_years,no_climate.latest_years),(7.,7.))
        blocked=storage.time_to_volume_bounds(1,8,inflow_m3_per_year=3,evaporation_m_per_year=1)
        self.assertIsNone(blocked.earliest_years)
        with self.assertRaisesRegex(ValueError,'not in a secondary'):
            storage.secondary_area_bounds(5)
        self.assertEqual(storage.state(5).stage_m,3)
        self.assertFalse(storage.state(5).partial_secondary_basin)
        self.assertEqual(storage.state(8).stage_m,4)
        at_spill=storage.sampled_water_mask(3)
        self.assertTrue(at_spill[2,1]);self.assertFalse(at_spill[2,3])
        filled=storage.sampled_water_mask(5)
        self.assertTrue(filled[2,1]);self.assertTrue(filled[2,3]);self.assertFalse(filled[2,2])
        self.assertTrue(storage.sampled_water_mask(8)[2,2])
        with self.assertRaisesRegex(ValueError,'geometry is unresolved'):
            storage.sampled_water_mask(4)
        self.assertEqual(storage.add_water(1,3),partial)
        with self.assertRaisesRegex(ValueError,'outside'):storage.add_water(8,1)

    def test_incomplete_boundary_or_inconsistent_initial_water_is_rejected(self):
        threshold=self.threshold.copy();threshold[2,0]=3;self.bed[2,0]=2
        with self.assertRaisesRegex(ValueError,'does not contain'):
            BasinStorage(self.bed,1,threshold,self.target,1,4,blocked_water=self.blocked)
        threshold=self.threshold.copy();threshold[2,2]=1;self.bed[2,2]=0
        with self.assertRaisesRegex(ValueError,'omits already-connected'):
            BasinStorage(self.bed,1,threshold,self.target,1,4,blocked_water=self.blocked)

    def test_unmodelled_adjacent_water_cannot_be_silently_excluded(self):
        with self.assertRaisesRegex(ValueError,'explicit blocked water'):
            BasinStorage(self.bed,1,self.threshold,self.target,1,4)
        with self.assertRaisesRegex(ValueError,'invalid blocked water'):
            BasinStorage(self.bed,1,self.threshold,self.target,1,4,blocked_water=self.blocked.astype(int))
        blocked=np.zeros(self.bed.shape,dtype=bool);blocked[1,3]=True
        with self.assertRaisesRegex(ValueError,'unmodelled water'):
            BasinStorage(self.bed,1,self.threshold,self.target,1,4,blocked_water=blocked)

    def test_completed_fills_match_direct_storage_at_random_stages(self):
        rng=np.random.default_rng(42)
        h=rng.uniform(-2,3,(7,7));area=rng.uniform(.5,2,h.shape)
        target=np.zeros(h.shape,dtype=bool);target[3,3]=True;h[3,3]=-1
        threshold=np.full(h.shape,np.inf)
        threshold[1:-1,1:-1]=np.maximum(h[1:-1,1:-1],0)+rng.uniform(.01,2,(5,5))
        threshold[target]=0
        basin=BasinStorage(h,area,threshold,target,0,4,blocked_water=np.zeros(h.shape,dtype=bool))
        for stage in rng.uniform(.01,3.99,100):
            connected=threshold<=stage
            direct=float(np.sum((stage-h[connected])*area[connected]))
            self.assertAlmostEqual(basin.state(direct).stage_m,stage,places=10)

    def test_climate_stops_before_a_secondary_basin_without_losing_water(self):
        basin=BasinStorage(self.bed,1,self.threshold,self.target,1,4,blocked_water=self.blocked)
        step=basin.advance_climate(1,2,inflow_m3_per_year=2)
        self.assertEqual(step.status,'secondary-basin')
        self.assertEqual(step.elapsed_years,1)
        self.assertEqual(step.state.volume_m3,3)
        self.assertEqual(step.inflow_m3,2)
        self.assertEqual(basin.advance_climate(3,1,inflow_m3_per_year=2).elapsed_years,0)
        assumed=basin.advance_climate(1,2,inflow_m3_per_year=3,evaporation_m_per_year=1,
                                      allow_uniform_single_column=True)
        self.assertEqual(assumed.status,'complete')
        self.assertEqual(assumed.state.volume_m3,4)
        self.assertTrue(assumed.state.partial_secondary_basin)
        self.assertEqual(assumed.evaporation_m3,3)
        with self.assertRaisesRegex(ValueError,'geometry is unresolved'):
            basin.sampled_water_mask(assumed.state.volume_m3)
        bounded=basin.advance_climate(1,10,inflow_m3_per_year=10,allow_uniform_single_column=True)
        self.assertEqual(bounded.status,'survey-stage-limit')
        self.assertAlmostEqual(bounded.elapsed_years,.7)
        self.assertEqual(bounded.state.volume_m3,8)

    def test_climate_accounts_for_evaporation_and_survey_limits(self):
        basin=BasinStorage(self.bed,1,self.threshold,self.target,1,4,blocked_water=self.blocked)
        step=basin.advance_climate(1,.5,inflow_m3_per_year=2,
                                   precipitation_m_per_year=1,evaporation_m_per_year=.5)
        self.assertEqual(step.status,'complete')
        self.assertAlmostEqual(step.state.volume_m3,2.25)
        self.assertAlmostEqual(step.inflow_m3,1)
        self.assertAlmostEqual(step.precipitation_m3,.5)
        self.assertAlmostEqual(step.evaporation_m3,.25)
        drying=basin.advance_climate(2,2,evaporation_m_per_year=1)
        self.assertEqual(drying.status,'below-survey')
        self.assertEqual(drying.elapsed_years,1)
        self.assertEqual(drying.state.volume_m3,1)

    def test_climate_uses_new_area_after_a_shoreline_transition(self):
        h=np.full((5,5),10.);h[2,2]=0;h[2,3]=2
        target=np.zeros(h.shape,dtype=bool);target[2,2]=True
        threshold=np.full(h.shape,np.inf);threshold[2,2]=1;threshold[2,3]=2
        basin=BasinStorage(h,1,threshold,target,1,4,blocked_water=np.zeros(h.shape,dtype=bool))
        result=basin.advance_climate(1,1,inflow_m3_per_year=2,precipitation_m_per_year=1)
        self.assertEqual(result.status,'complete')
        self.assertAlmostEqual(result.state.volume_m3,14/3)
        self.assertAlmostEqual(result.precipitation_m3,5/3)
        ambiguous=basin.advance_climate(2,1,inflow_m3_per_year=1.5,evaporation_m_per_year=1)
        self.assertEqual(ambiguous.status,'ambiguous-area-transition')
        self.assertEqual(ambiguous.elapsed_years,0)

    def test_explicit_dry_basin_seed_does_not_invent_open_water_rain(self):
        h=np.full((5,5),10.);h[2,2]=0
        seed=np.zeros(h.shape,dtype=bool);seed[2,2]=True
        threshold=np.full(h.shape,np.inf);threshold[2,2]=0
        blocked=np.zeros(h.shape,dtype=bool)
        with self.assertRaisesRegex(ValueError,'thresholds'):
            BasinStorage(h,1,threshold,seed,0,4,blocked_water=blocked)
        basin=BasinStorage(h,1,threshold,seed,0,4,blocked_water=blocked,allow_dry_seed=True)
        dry=basin.advance_climate(0,1,precipitation_m_per_year=3)
        self.assertEqual(dry.state.volume_m3,0)
        self.assertFalse(basin.sampled_water_mask(0).any())
        self.assertEqual(dry.precipitation_m3,0)
        self.assertIsNone(basin.time_to_volume_bounds(0,1,precipitation_m_per_year=3).earliest_years)
        supplied=basin.advance_climate(0,1,inflow_m3_per_year=1)
        self.assertEqual(supplied.state.volume_m3,1)
        self.assertTrue(basin.sampled_water_mask(1)[2,2])
        self.assertEqual(supplied.inflow_m3,1)


if __name__=='__main__':unittest.main()
