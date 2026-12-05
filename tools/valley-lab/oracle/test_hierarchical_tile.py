import unittest
import numpy as np
from fixed_reach import FixedReachLayout
from hierarchical_tile import HierarchicalTileConfig, HierarchicalTileSolver
from sediment_flux import SedimentConfig
from teacher_grid import LAKE, TeacherGrid


class FakePlanet:
    def __init__(self, invalid=False):
        self.invalid = invalid
        self.calls = []
    def window(self, grid, meta):
        self.calls.append(meta['originSouthEastM'])
        assert meta['worldFingerprint'] == 'a'*64
        inflow = np.zeros(grid.base.shape)
        inflow[grid.base.shape[0]//2, 1] = np.nan if self.invalid else 100.
        return inflow, [{'dischargeM3PerYear': 100.}]


class HierarchicalTileTests(unittest.TestCase):
    def source(self):
        n = 129
        y,x = np.mgrid[:n,:n]
        height = 100. + .1*x + .05*y
        kind = np.zeros((n,n), dtype=np.uint8)
        kind[63:66,63:66] = LAKE
        height[kind == LAKE] = 80.
        grid = TeacherGrid(height,64.,water_kind=kind,water_level=90.,runoff=1.)
        grid.meta = {'lat':-7.9,'lon':160.4,'radius':131072.,'originSouthEastM':[0.,0.],
                     'worldFingerprint':'a'*64}
        return grid

    def test_independent_tiles_match_and_preserve_water(self):
        source = self.source()
        layout = FixedReachLayout(8,8,2)
        config = HierarchicalTileConfig(years=500,step_years=500)
        planet_a,planet_b = FakePlanet(),FakePlanet()
        a = HierarchicalTileSolver(source,layout,planet_a,config).field()
        b = HierarchicalTileSolver(source,layout,planet_b,config).field()
        source.rain[:] = 100.
        source.meta['lat'] = 40.
        y,x = np.mgrid[-8:9,-8:9]
        actual, expected = a.evaluate(y,x), b.evaluate(y,x)
        np.testing.assert_array_equal(actual,expected)
        np.testing.assert_allclose(actual[7:10,7:10],80.,atol=1e-12,rtol=0)
        self.assertTrue(planet_a.calls)
        self.assertEqual(planet_a.calls,planet_b.calls)

    def test_parent_inflow_is_required_once_and_must_be_valid(self):
        source = self.source()
        layout = FixedReachLayout(8,8,2)
        config = HierarchicalTileConfig(years=500,step_years=500)
        source.inflow[4,4] = 1.
        with self.assertRaisesRegex(ValueError,'only by the shared planet'):
            HierarchicalTileSolver(source,layout,FakePlanet(),config)
        source.inflow[4,4] = 0.
        field = HierarchicalTileSolver(source,layout,FakePlanet(invalid=True),config).field()
        with self.assertRaisesRegex(ValueError,'invalid boundary discharge'):
            field.evaluate(0,0)

    def test_rejects_a_padded_window_larger_than_cap(self):
        with self.assertRaisesRegex(ValueError,'32.8 km'):
            HierarchicalTileSolver(self.source(),FixedReachLayout(64,256,8),FakePlanet())

    def test_optional_sediment_reports_a_balanced_tile_budget(self):
        cfg = HierarchicalTileConfig(years=500,step_years=500,sediment=SedimentConfig())
        solver = HierarchicalTileSolver(self.source(),FixedReachLayout(8,8,2),FakePlanet(),cfg)
        solver.field().evaluate(4,4)
        budget = solver.tile_sediment[(0,0)]
        self.assertGreater(budget['erodedM3'],0.)
        self.assertAlmostEqual(budget['erodedM3'],budget['depositedM3']+budget['exportedM3']+budget['heldM3'],places=6)

    def test_bounded_parent_limits_survive_tile_solving_and_blending(self):
        original=self.source()
        source=TeacherGrid(original.base,original.dx,water_kind=original.water_kind,water_level=original.level,
                           runoff=1.,uplift=.01,max_cut=.1,max_fill=.05)
        source.meta=original.meta.copy()
        cfg=HierarchicalTileConfig(years=500,step_years=500)
        field=HierarchicalTileSolver(source,FixedReachLayout(8,8,2),FakePlanet(),cfg).field()
        y,x=np.mgrid[-8:9,-8:9];result=field.evaluate(y,x);base=source.base[64+y,64+x]
        self.assertTrue(np.all(result>=base-.1-1e-10))
        self.assertTrue(np.all(result<=base+.05+1e-10))
        np.testing.assert_allclose(result[7:10,7:10],80.,atol=1e-12,rtol=0)

    def test_fine_guard_requires_and_uses_the_copied_teacher_bound(self):
        original=self.source();layout=FixedReachLayout(8,8,2)
        unbounded=HierarchicalTileSolver(original,layout,FakePlanet(),HierarchicalTileConfig(years=500,step_years=500))
        before=np.full((50,50),20.);after=np.full((50,50),16.);wet=np.zeros(before.shape,dtype=bool);wet[24:26,24:26]=True
        floor=np.full(before.shape,np.nan);floor[23:27,23:27]=19.
        with self.assertRaisesRegex(ValueError,'finite teacher'):
            unbounded.guard_fine_tile(before,after,wet,floor,1.,(12,35,12,35))
        bounded_source=TeacherGrid(original.base,original.dx,water_kind=original.water_kind,water_level=original.level,
                                   runoff=1.,max_cut=4.,max_fill=2.)
        bounded_source.meta=original.meta.copy()
        solver=HierarchicalTileSolver(bounded_source,layout,FakePlanet(),HierarchicalTileConfig(years=500,step_years=500))
        guarded,info=solver.guard_fine_tile(before,after,wet,floor,1.,(12,35,12,35))
        self.assertEqual(info['globalSupportBoundM'],8.)
        np.testing.assert_array_equal(guarded[12:14,12:14],np.full((2,2),20.))
        self.assertEqual(info['unresolvedCorrectionEdges'],0)

    def test_optional_subcell_screening_rejects_missing_or_flagged_parent_edges(self):
        layout=FixedReachLayout(8,8,2)
        config=HierarchicalTileConfig(years=500,step_years=500,require_subcell_screening=True)
        with self.assertRaisesRegex(ValueError,'requires surveyed'):
            HierarchicalTileSolver(self.source(),layout,FakePlanet(),config)
        class ScreenedPlanet(FakePlanet):
            def __init__(self,status):
                super().__init__();self.status=status;self.uncertainty=np.zeros(1,dtype=np.uint8)
                self.subcell_source_cells=np.empty(0,dtype=np.int64)
            def possible_subcell_water(self,grid,meta):
                return self.subcell_source_cells
            def window(self,grid,meta):
                inflow,edges=super().window(grid,meta)
                edges[0]['sampledSubcellInfluence']=self.status
                return inflow,edges
        for status in ('detected','unassessed'):
            solver=HierarchicalTileSolver(self.source(),layout,ScreenedPlanet(status),config)
            with self.assertRaisesRegex(ValueError,'affected by or unassessed'):
                solver.field().evaluate(0,0)
        solver=HierarchicalTileSolver(self.source(),layout,ScreenedPlanet('not-detected'),config)
        self.assertTrue(np.isfinite(solver.field().evaluate(0,0)))
        planet=ScreenedPlanet('not-detected');planet.subcell_source_cells=np.array([42])
        solver=HierarchicalTileSolver(self.source(),layout,planet,config)
        with self.assertRaisesRegex(ValueError,'may intersect'):
            solver.field().evaluate(0,0)

    def test_terminal_screening_requires_classification_and_rejects_unresolved_inflow(self):
        layout=FixedReachLayout(8,8,2)
        config=HierarchicalTileConfig(years=500,step_years=500,require_ocean_terminal_inflow=True)
        with self.assertRaisesRegex(ValueError,'classified parent'):
            HierarchicalTileSolver(self.source(),layout,FakePlanet(),config)
        class ClassifiedPlanet(FakePlanet):
            def __init__(self,status):
                super().__init__();self.status=status;self.terminal_class=np.zeros(1,dtype=np.uint8)
            def window(self,grid,meta):
                inflow,edges=super().window(grid,meta);edges[0]['parentTerminal']=self.status
                return inflow,edges
        for status in ('dry-unresolved','lake-unbudgeted','unassessed'):
            solver=HierarchicalTileSolver(self.source(),layout,ClassifiedPlanet(status),config)
            with self.assertRaisesRegex(ValueError,'dry or unbudgeted'):
                solver.field().evaluate(0,0)
        solver=HierarchicalTileSolver(self.source(),layout,ClassifiedPlanet('ocean'),config)
        self.assertTrue(np.isfinite(solver.field().evaluate(0,0)))


if __name__ == '__main__': unittest.main()
