import sys
import unittest
from pathlib import Path
import numpy as np

sys.path.insert(0,str(Path(__file__).parent/'experiments'))
from residual_warp import prepare_relief,warp_residual
from teacher_grid import TeacherGrid,LAND,LAKE


class ResidualWarpTests(unittest.TestCase):
    def test_flat_terrain_and_zero_displacement_remain_unchanged(self):
        grid=TeacherGrid(np.full((33,33),10.),64.)
        result,_=warp_residual(grid,grid.base)
        np.testing.assert_array_equal(result.height,grid.base)
        h=grid.base.copy();h[10:20,10:20]-=3;grid.constrain(h)
        result,_=warp_residual(grid,h,amplitude_m=0.)
        np.testing.assert_array_equal(result.height,h)

    def test_wet_beds_stages_and_rim_are_preserved(self):
        h=np.full((65,65),100.);h[31:34,31:34]=99.
        kind=np.full(h.shape,LAND);kind[31:34,31:34]=LAKE
        levels=np.full(h.shape,np.nan);levels[kind==LAKE]=100.
        grid=TeacherGrid(h,64.,water_kind=kind,water_level=levels)
        eroded=h-5.;grid.constrain(eroded)
        result,_=warp_residual(grid,eroded)
        np.testing.assert_array_equal(result.height[grid.water],grid.base[grid.water])
        np.testing.assert_array_equal(result.water_kind,grid.water_kind)
        np.testing.assert_array_equal(result.water_level[grid.water],grid.level[grid.water])
        np.testing.assert_array_equal(result.height[grid.rim],grid.base[grid.rim])
        self.assertTrue(np.all(result.height[grid.active]>=grid.floor[grid.active]))
        prepared,_=prepare_relief(grid)
        np.testing.assert_array_equal(prepared.height[grid.water],grid.base[grid.water])
        np.testing.assert_array_equal(prepared.height[grid.rim],grid.base[grid.rim])
        self.assertTrue(np.all(prepared.height[grid.active]>=grid.floor[grid.active]))

    def test_prepared_flat_terrain_remains_flat(self):
        grid=TeacherGrid(np.full((33,33),10.),64.)
        result,_=prepare_relief(grid)
        np.testing.assert_array_equal(result.height,grid.base)

    def test_prepared_land_is_independent_of_existing_lake_bed_depth(self):
        y,x=np.mgrid[:65,:65];base=100.+.1*x+.2*y
        kind=np.full(base.shape,LAND);kind[29:36,29:36]=LAKE
        levels=np.full(base.shape,np.nan);levels[kind==LAKE]=100.
        outputs=[]
        for bed in (99.,-900.):
            height=base.copy();height[kind==LAKE]=bed
            grid=TeacherGrid(height,64.,water_kind=kind,water_level=levels)
            result,_=prepare_relief(grid);outputs.append(result.height)
        np.testing.assert_allclose(outputs[0][kind==LAND],outputs[1][kind==LAND],atol=1e-10,rtol=0)

    def test_shared_planar_interior_uses_the_same_world_displacement(self):
        n=129;dx=64.;origin_shift=2048.;y,x=np.indices((n,n));results=[]
        for origin in (0.,origin_shift):
            grid=TeacherGrid(np.full((n,n),100.),dx);grid.meta={'originSouthEastM':[0.,origin]}
            wx=(x-(n-1)/2)*dx+origin;wy=(y-(n-1)/2)*dx
            h=grid.base-5-2*np.sin(wx/370.)-np.cos(wy/520.);grid.constrain(h)
            result,_=warp_residual(grid,h);results.append(result.height)
        np.testing.assert_allclose(results[0][20:-20,52:-20],results[1][20:-20,20:-52],atol=1e-10,rtol=0)

    def test_invalid_or_folded_controls_are_rejected(self):
        grid=TeacherGrid(np.full((33,33),10.),64.)
        with self.assertRaisesRegex(ValueError,'settings'):
            warp_residual(grid,grid.base,amplitude_m=-1)
        with self.assertRaisesRegex(ValueError,'folds'):
            warp_residual(grid,grid.base,amplitude_m=10000,wavelength_m=100)


if __name__=='__main__':unittest.main()
