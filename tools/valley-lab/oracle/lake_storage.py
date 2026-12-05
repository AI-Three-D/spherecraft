"""Experimental finite-volume storage for an explicitly surveyed lake.

This component does not infer a basin, water mask, receiver or river. The
caller owns the stage-volume/area curves and, separately, any permitted
outlet rating. Fluxes are m3/year, climate rates m/year, and time is years.
Climate exchange uses the surface area at the start of the step; callers
must resolve its timestep error. A rating curve is integrated implicitly so
the outlet cannot discharge water that is not available in storage.
Area is interpolated linearly with stage, and volume is its integral; supplied
volume knots must agree with that geometry. This is a geometric approximation,
not evidence that the underlying survey resolves the whole basin.
"""
from dataclasses import dataclass

import numpy as np


def _curve(values, name):
    result=np.array(values,dtype=float,copy=True)
    if result.ndim!=1 or len(result)<2 or not np.isfinite(result).all():
        raise ValueError(f'{name} must be a finite one-dimensional curve')
    return result


def _outlet_curve(stage, outlet_stages_m, outlet_flows_m3_per_year):
    if (outlet_stages_m is None)!=(outlet_flows_m3_per_year is None):
        raise ValueError('an outlet requires both stages and flows')
    if outlet_stages_m is None:return None,None
    outlet_stage=_curve(outlet_stages_m,'outlet stage');outlet_flow=_curve(outlet_flows_m3_per_year,'outlet flow')
    if (len(outlet_stage)!=len(outlet_flow) or np.any(np.diff(outlet_stage)<=0) or
        np.any(outlet_flow<0) or np.any(np.diff(outlet_flow)<0) or outlet_flow[0]!=0 or
        outlet_stage[0]<stage[0] or outlet_stage[-1]!=stage[-1]):
        raise ValueError('invalid outlet rating or surveyed stage coverage')
    return outlet_stage,outlet_flow


@dataclass(frozen=True)
class LakeStep:
    volume_m3: float
    stage_m: float
    precipitation_m3: float
    evaporation_m3: float
    unmet_evaporation_m3: float
    outflow_m3: float
    residual_m3: float


class LakeStorage:
    def __init__(self, stages_m, volumes_m3, areas_m2, *, outlet_stages_m=None, outlet_flows_m3_per_year=None):
        stage=_curve(stages_m,'stage');volume=_curve(volumes_m3,'volume');area=_curve(areas_m2,'area')
        if (len(stage)!=len(volume) or len(stage)!=len(area) or np.any(np.diff(stage)<=0) or
            volume[0]!=0 or np.any(np.diff(volume)<=0) or np.any(area<0) or np.any(np.diff(area)<0)):
            raise ValueError('invalid lake stage, volume or area curve')
        with np.errstate(over='ignore',invalid='ignore'):
            segment_volume=(area[:-1]+area[1:])*.5*np.diff(stage)
        if not np.isfinite(segment_volume).all() or not np.allclose(np.diff(volume),segment_volume,rtol=1e-10,atol=1e-10):
            raise ValueError('lake volume must integrate the supplied surface area')
        outlet_stage,outlet_flow=_outlet_curve(stage,outlet_stages_m,outlet_flows_m3_per_year)
        for value in (stage,volume,area,outlet_stage,outlet_flow):
            if value is not None:value.setflags(write=False)
        self.stage,self.volume,self.area=stage,volume,area
        self.outlet_stage,self.outlet_flow=outlet_stage,outlet_flow

    def stage_at_volume(self, value):
        if not np.isfinite(value) or value<0 or value>self.volume[-1]:raise ValueError('volume outside surveyed lake')
        if value==self.volume[-1]:return float(self.stage[-1])
        i=int(np.searchsorted(self.volume,value,side='right')-1)
        delta=value-self.volume[i]
        slope=(self.area[i+1]-self.area[i])/(self.stage[i+1]-self.stage[i])
        if delta==0:return float(self.stage[i])
        with np.errstate(over='ignore',invalid='ignore',divide='ignore'):
            root=np.sqrt(self.area[i]*self.area[i]+2*slope*delta)
            result=self.stage[i]+2*delta/(self.area[i]+root)
        if not np.isfinite(result) or not np.isfinite(root):raise ValueError('lake geometry calculation overflow')
        return float(result)

    def area_at_stage(self, value):
        if not np.isfinite(value) or value<self.stage[0] or value>self.stage[-1]:raise ValueError('stage outside surveyed lake')
        return float(np.interp(value,self.stage,self.area))

    def step(self, volume_m3, years, *, inflow_m3_per_year=0., precipitation_m_per_year=0., evaporation_m_per_year=0.):
        values=np.array([volume_m3,years,inflow_m3_per_year,precipitation_m_per_year,evaporation_m_per_year],dtype=float)
        if not np.isfinite(values).all() or volume_m3<0 or volume_m3>self.volume[-1] or years<=0 or np.any(values[2:]<0):
            raise ValueError('invalid lake storage or forcing')
        initial_stage=self.stage_at_volume(volume_m3)
        area=self.area_at_stage(initial_stage)
        with np.errstate(over='ignore',invalid='ignore'):
            incoming=years*inflow_m3_per_year
            rain=years*precipitation_m_per_year*area
            demand=years*evaporation_m_per_year*area
            available=volume_m3+incoming+rain
        if not np.isfinite([incoming,rain,demand,available]).all():raise ValueError('lake forcing overflow')
        evaporation=min(demand,available);unmet=demand-evaporation;available-=evaporation
        if self.outlet_stage is None:
            new_volume=available
        elif (available<=self.volume[-1] and
              np.interp(self.stage_at_volume(available),self.outlet_stage,self.outlet_flow,left=0.)==0):
            # Preserve exact zero flow below the sill, including at the
            # floating-point limits of the implicit solve.
            new_volume=available
        else:
            with np.errstate(over='ignore',invalid='ignore'):
                capacity_balance=self.volume[-1]+years*self.outlet_flow[-1]
            if not np.isfinite(capacity_balance):raise ValueError('lake outlet calculation overflow')
            if available>capacity_balance:raise ValueError('lake exceeds surveyed capacity and outlet rating')
            low,high=0.,min(float(available),float(self.volume[-1]))
            # The stored-volume plus outlet-volume function is monotonic. A
            # bracket in volume prevents the numerical solve creating water.
            for _ in range(64):
                mid=low+(high-low)/2
                rate=float(np.interp(self.stage_at_volume(mid),self.outlet_stage,self.outlet_flow,left=0.))
                if mid+years*rate>available:high=mid
                else:low=mid
            new_volume=low+(high-low)/2
        if new_volume>self.volume[-1]:raise ValueError('lake exceeds surveyed capacity without an outlet')
        outflow=available-new_volume
        residual=volume_m3+incoming+rain-evaporation-outflow-new_volume
        return LakeStep(float(new_volume),self.stage_at_volume(new_volume),float(rain),
                        float(evaporation),float(unmet),float(outflow),float(residual))


class SampledLakeStorage(LakeStorage):
    """Piecewise-constant area from explicitly owned, sampled wet columns.

    Each elevation represents a supplied column of horizontal area. The
    caller is responsible for a complete footprint and suitable area weights.
    The upper stage must not exceed the survey's known coverage: no terrain or
    water is extrapolated outside those columns.
    """
    def __init__(self, bed_elevations_m, column_areas_m2, maximum_stage_m, *, outlet_stages_m=None, outlet_flows_m3_per_year=None):
        bed=np.asarray(bed_elevations_m,dtype=float)
        area=np.asarray(column_areas_m2,dtype=float)
        if area.ndim==0:area=np.full(bed.shape,area)
        if (bed.ndim!=1 or not bed.size or area.shape!=bed.shape or not np.isfinite(bed).all() or
            not np.isfinite(area).all() or np.any(area<=0) or not np.isfinite(maximum_stage_m) or np.any(bed>=maximum_stage_m)):
            raise ValueError('invalid surveyed wet columns or maximum stage')
        levels,inverse=np.unique(bed,return_inverse=True)
        weights=np.bincount(inverse,weights=area)
        stage=np.r_[levels,float(maximum_stage_m)]
        with np.errstate(over='ignore',invalid='ignore'):
            wet_area=np.cumsum(weights)
            volume=np.r_[0.,np.cumsum(wet_area*np.diff(stage))]
        if not np.isfinite(volume).all() or not np.isfinite(wet_area).all() or np.any(np.diff(volume)<=0):
            raise ValueError('surveyed lake geometry overflow or lost precision')
        outlet_stage,outlet_flow=_outlet_curve(stage,outlet_stages_m,outlet_flows_m3_per_year)
        for value in (stage,volume,wet_area,outlet_stage,outlet_flow):
            if value is not None:value.setflags(write=False)
        self.stage,self.volume,self.area=stage,volume,wet_area
        self.outlet_stage,self.outlet_flow=outlet_stage,outlet_flow

    def stage_at_volume(self, value):
        if not np.isfinite(value) or value<0 or value>self.volume[-1]:raise ValueError('volume outside surveyed lake')
        return float(np.interp(value,self.volume,self.stage))

    def area_at_stage(self, value):
        if not np.isfinite(value) or value<self.stage[0] or value>self.stage[-1]:raise ValueError('stage outside surveyed lake')
        index=int(np.searchsorted(self.stage[:-1],value,side='left'))-1
        return 0. if index<0 else float(self.area[index])
