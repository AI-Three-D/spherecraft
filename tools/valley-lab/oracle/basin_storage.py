"""Experimental storage curve for a bounded, explicitly sampled basin.

The caller supplies dry columns, an initial lake, their areas and their
minimum connected stages. On reaching a saddle, lower connected columns may
need to fill while the source lake remains at that saddle. That volume is
represented as a stage plateau, not as water appearing instantaneously.
This idealizes instantaneous redistribution at the saddle; it is not a
finite-rate spillway or backwater model.

Only supplied water and uniform climate rates are advanced. Channel
hydraulics, erosion, groundwater, variable climate and the shape of partially
filled secondary basins are not solved.
No water mask is created, and no stage touching the input edge is accepted.
An explicitly opted-in dry seed starts with zero stored water; rainfall on its
dry ground must enter as caller-supplied land runoff, not open-water rainfall.
"""
from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class BasinStorageStep:
    volume_m3: float
    stage_m: float
    partial_secondary_basin: bool


@dataclass(frozen=True)
class BasinClimateStep:
    state: BasinStorageStep
    elapsed_years: float
    inflow_m3: float
    precipitation_m3: float
    evaporation_m3: float
    status: str


@dataclass(frozen=True)
class SecondaryAreaBounds:
    minimum_m2: float
    maximum_m2: float


@dataclass(frozen=True)
class SecondaryFillTimeBounds:
    minimum_net_rate_m3_per_year: float
    maximum_net_rate_m3_per_year: float
    earliest_years: float | None
    latest_years: float | None


@dataclass(frozen=True)
class BasinTimeBounds:
    earliest_years: float | None
    latest_years: float | None


class BasinStorage:
    def __init__(self, bed, area, threshold, initial_lake, initial_stage, max_stage, *, blocked_water=None,
                 allow_dry_seed=False):
        h=np.asarray(bed,dtype=float);weights=np.asarray(area,dtype=float)
        t=np.asarray(threshold,dtype=float);lake=np.asarray(initial_lake)
        if weights.ndim==0:weights=np.full(h.shape,weights)
        if (h.ndim!=2 or min(h.shape)<3 or weights.shape!=h.shape or t.shape!=h.shape or lake.shape!=h.shape or lake.dtype.kind!='b' or
            not np.isfinite(h).all() or not np.isfinite(weights).all() or np.any(weights<=0) or
            np.isnan(t).any() or np.isneginf(t).any() or not lake.any() or
            not np.isfinite([initial_stage,max_stage]).all() or max_stage<=initial_stage):
            raise ValueError('invalid sampled basin geometry')
        if not isinstance(allow_dry_seed,bool):raise ValueError('dry seed setting must be boolean')
        dry_seed=allow_dry_seed and np.all(h[lake]==initial_stage)
        if (np.any(h[lake]>initial_stage) or (np.any(h[lake]==initial_stage) and not dry_seed) or np.any(t[lake]!=initial_stage) or
            np.any(t[np.isfinite(t)]<initial_stage) or
            np.any(t[~lake]<h[~lake])):
            raise ValueError('basin connection thresholds are inconsistent')
        if np.any((~lake)&(t<=initial_stage)&(h<initial_stage)):
            raise ValueError('initial lake omits already-connected submerged samples')
        edge=np.zeros(h.shape,dtype=bool);edge[[0,-1],:]=True;edge[:,[0,-1]]=True
        if np.any(edge&(t<=max_stage)):
            raise ValueError('survey does not contain the basin up to the requested stage')
        if blocked_water is None:raise ValueError('an explicit blocked water mask is required')
        blocked=np.asarray(blocked_water)
        if blocked.shape!=h.shape or blocked.dtype.kind!='b' or np.any(blocked&lake) or np.any(blocked&np.isfinite(t)):
            raise ValueError('invalid blocked water mask')
        reachable=t<=max_stage;contact=np.zeros(h.shape,dtype=bool)
        contact[1:,:]|=reachable[:-1,:];contact[:-1,:]|=reachable[1:,:]
        contact[:,1:]|=reachable[:,:-1];contact[:,:-1]|=reachable[:,1:]
        if np.any(blocked&contact):raise ValueError('basin may connect to unmodelled water')
        with np.errstate(over='ignore',invalid='ignore'):
            initial_volume=float(np.sum((initial_stage-h[lake])*weights[lake]))
            active_area=float(np.sum(weights[lake]))
        if not np.isfinite([initial_volume,active_area]).all() or active_area<=0:
            raise ValueError('basin volume overflow')
        candidates=(~lake)&np.isfinite(t)&(t<=max_stage)
        levels=t[candidates];bed_values=h[candidates];areas=weights[candidates]
        order=np.argsort(levels,kind='stable');levels=levels[order];bed_values=bed_values[order];areas=areas[order]
        volumes=[initial_volume];stages=[float(initial_stage)];intervals=[];event_geometry=[]
        stage=float(initial_stage);volume=initial_volume;i=0
        while i<len(levels):
            end=i+1
            while end<len(levels) and levels[end]==levels[i]:end+=1
            next_stage=float(levels[i]);before=volume+active_area*(next_stage-stage)
            if not np.isfinite(before):raise ValueError('basin volume overflow')
            if next_stage>stage and before<=volume:raise ValueError('basin volume lost precision')
            if before>volume:volumes.append(before);stages.append(next_stage)
            jump=float(np.sum((next_stage-bed_values[i:end])*areas[i:end]))
            if not np.isfinite(jump) or jump<0:raise ValueError('invalid secondary basin volume')
            after=before+jump
            if jump>0:
                if after<=before or not np.isfinite(after):raise ValueError('secondary basin volume lost precision')
                intervals.append((before,after));volumes.append(after);stages.append(next_stage)
                depths=next_stage-bed_values[i:end];wet=depths>0
                depths=depths[wet].copy();event_areas=areas[i:end][wet].copy()
                sort=np.argsort(-depths,kind='stable');depths=depths[sort];event_areas=event_areas[sort]
                depths.setflags(write=False);event_areas.setflags(write=False)
                event_geometry.append((before,after,active_area,depths,event_areas))
            volume,stage=after,next_stage;active_area+=float(np.sum(areas[i:end]));i=end
        if max_stage>stage:
            final=volume+active_area*(max_stage-stage)
            if not np.isfinite(final) or final<=volume:raise ValueError('basin capacity is invalid or lost precision')
            volumes.append(final);stages.append(float(max_stage))
        if len(volumes)<2:raise ValueError('basin capacity is invalid or lost precision')
        self.volumes=np.asarray(volumes);self.stages=np.asarray(stages);self.filling_intervals=tuple(intervals)
        self._event_geometry=tuple(event_geometry)
        self._event_by_low={event[0]:event for event in event_geometry}
        self.dry_seed=bool(dry_seed)
        self._bed=h.copy();self._threshold=t.copy()
        self._bed.setflags(write=False);self._threshold.setflags(write=False)
        self.volumes.setflags(write=False);self.stages.setflags(write=False)

    def state(self, volume_m3):
        if not np.isfinite(volume_m3) or volume_m3<self.volumes[0] or volume_m3>self.volumes[-1]:
            raise ValueError('volume outside surveyed basin storage')
        stage=float(np.interp(volume_m3,self.volumes,self.stages))
        partial=any(low<volume_m3<high for low,high in self.filling_intervals)
        return BasinStorageStep(float(volume_m3),stage,partial)

    def add_water(self, volume_m3, added_m3):
        if not np.isfinite(added_m3) or added_m3<0:raise ValueError('added volume must be finite and nonnegative')
        self.state(volume_m3)
        with np.errstate(over='ignore',invalid='ignore'):total=volume_m3+added_m3
        return self.state(total)

    def sampled_water_mask(self, volume_m3):
        """Return sampled inundation where the idealized geometry is complete.

        This does not publish water or verify continuity between samples. A
        partially filled secondary basin has no uniquely known surface and
        is rejected instead of being marked entirely wet.
        """
        state=self.state(volume_m3)
        if state.partial_secondary_basin:raise ValueError('secondary-basin water geometry is unresolved')
        wet=(self._threshold<=state.stage_m)&(self._bed<state.stage_m)
        if volume_m3 in self._event_by_low:
            # At the start of a fill the lower, newly connected depression
            # has not yet received its required volume.
            wet &= self._threshold!=state.stage_m
        return wet

    def secondary_area_bounds(self, volume_m3):
        """Conservative area bounds while a secondary basin is filling.

        The lower bound allows fractional columns and fills the deepest
        available columns first. The upper bound allows all such columns to
        be wet at arbitrarily small depth. Neither bound specifies a surface.
        """
        state=self.state(volume_m3)
        if not state.partial_secondary_basin:raise ValueError('volume is not in a secondary-basin fill')
        for low,high,source_area,depths,areas in self._event_geometry:
            if low<volume_m3<high:
                capacity=np.cumsum(depths*areas);amount=volume_m3-low
                index=min(int(np.searchsorted(capacity,amount,side='left')),len(depths)-1)
                previous=0. if index==0 else float(capacity[index-1])
                partial=np.clip((amount-previous)/depths[index],0.,areas[index])
                minimum=source_area+float(areas[:index].sum())+partial
                maximum=source_area+float(areas.sum())
                return SecondaryAreaBounds(float(minimum),float(maximum))
        raise RuntimeError('secondary basin geometry is missing')

    def secondary_fill_time_bounds(self, volume_m3, *, inflow_m3_per_year=0.,
                                   precipitation_m_per_year=0., evaporation_m_per_year=0.):
        """Bound fill time with unknown wet area under constant forcing.

        No outlet is represented. If the net rate might be nonpositive, the
        upper fill time is unknown; no particular water surface is implied.
        """
        self.state(volume_m3)
        forcing=np.asarray([inflow_m3_per_year,precipitation_m_per_year,evaporation_m_per_year],dtype=float)
        if not np.isfinite(forcing).all() or np.any(forcing<0):raise ValueError('invalid basin climate forcing')
        for low,high,source_area,_,areas in self._event_geometry:
            if low<=volume_m3<high:
                max_area=source_area+float(areas.sum())
                with np.errstate(over='ignore',invalid='ignore'):
                    rates=inflow_m3_per_year+(precipitation_m_per_year-evaporation_m_per_year)*np.array([source_area,max_area])
                if not np.isfinite(rates).all():raise ValueError('secondary fill rate overflow')
                qmin,qmax=float(np.min(rates)),float(np.max(rates));remaining=high-volume_m3
                return SecondaryFillTimeBounds(qmin,qmax,
                    float(remaining/qmax) if qmax>0 else None,
                    float(remaining/qmin) if qmin>0 else None)
        raise ValueError('volume is not at or inside a secondary-basin fill')

    def time_to_volume_bounds(self, volume_m3, target_m3, *, inflow_m3_per_year=0.,
                              precipitation_m_per_year=0., evaporation_m_per_year=0.):
        """Bound the time to a larger volume with no inferred outlet.

        Assumes constant nonnegative input rates and monotonic filling. The
        duration across an unresolved secondary basin is bounded using its
        possible wet areas; a nonpositive rate makes a bound unknown.
        """
        self.state(volume_m3);self.state(target_m3)
        if target_m3<volume_m3:raise ValueError('target volume must not decrease')
        forcing=np.asarray([inflow_m3_per_year,precipitation_m_per_year,evaporation_m_per_year],dtype=float)
        if not np.isfinite(forcing).all() or np.any(forcing<0):raise ValueError('invalid basin climate forcing')
        # A dry seed has no open-water surface. Rain on its dry ground must
        # arrive through explicitly supplied terrestrial runoff instead.
        if self.dry_seed and volume_m3==0 and target_m3>0 and inflow_m3_per_year==0:
            return BasinTimeBounds(None,None)
        elapsed_min=elapsed_max=0.;v=float(volume_m3)
        while v<target_m3:
            i=int(np.searchsorted(self.volumes,v,side='right')-1)
            end=min(float(self.volumes[i+1]),float(target_m3));delta=end-v
            dh=self.stages[i+1]-self.stages[i]
            if dh==0:
                event=self._event_by_low.get(self.volumes[i])
                if event is None:raise RuntimeError('secondary basin geometry is missing')
                _,_,source_area,_,areas=event
                area=np.array([source_area,source_area+float(areas.sum())])
            else:
                area=np.array([(self.volumes[i+1]-self.volumes[i])/dh])
            with np.errstate(over='ignore',invalid='ignore'):
                rates=inflow_m3_per_year+(precipitation_m_per_year-evaporation_m_per_year)*area
            if not np.isfinite(rates).all():raise ValueError('basin fill rate overflow')
            qmin,qmax=float(np.min(rates)),float(np.max(rates))
            if qmax<=0:return BasinTimeBounds(None,None)
            elapsed_min+=delta/qmax
            if elapsed_max is not None:
                elapsed_max=elapsed_max+delta/qmin if qmin>0 else None
            if not np.isfinite(elapsed_min) or (elapsed_max is not None and not np.isfinite(elapsed_max)):
                raise ValueError('basin fill time overflow')
            v=end
        return BasinTimeBounds(float(elapsed_min),None if elapsed_max is None else float(elapsed_max))

    def advance_climate(self, volume_m3, years, *, inflow_m3_per_year=0.,
                        precipitation_m_per_year=0., evaporation_m_per_year=0.,
                        allow_uniform_single_column=False):
        """Advance across known area segments and stop before unknown geometry.

        Rates are uniform and constant during the requested interval. A
        secondary-basin fill, uncovered stage, or ambiguous area transition
        returns early with its actual elapsed time and accounted fluxes.
        An explicit diagnostic option treats a single sampled secondary column
        as uniformly wet while it fills; subcell geometry is still unverified.
        """
        values=np.asarray([years,inflow_m3_per_year,precipitation_m_per_year,evaporation_m_per_year],dtype=float)
        if not np.isfinite(values).all() or years<=0 or np.any(values[1:]<0):raise ValueError('invalid basin climate forcing')
        if not isinstance(allow_uniform_single_column,bool):raise ValueError('single-column setting must be boolean')
        self.state(volume_m3)
        if self.dry_seed and volume_m3==0 and inflow_m3_per_year==0:
            return BasinClimateStep(self.state(0.),float(years),0.,0.,0.,'complete')
        v=float(volume_m3);elapsed=rain=evap=inflow=0.;status='complete'
        net_depth=precipitation_m_per_year-evaporation_m_per_year
        def segment(i):
            if i<0 or i>=len(self.volumes)-1:return None
            dh=self.stages[i+1]-self.stages[i]
            if dh==0:
                event=self._event_by_low.get(self.volumes[i])
                if not allow_uniform_single_column or event is None or len(event[3])!=1:return None
                area=event[2]+float(event[4][0])
            else:area=(self.volumes[i+1]-self.volumes[i])/dh
            q=inflow_m3_per_year+net_depth*area
            if not np.isfinite([area,q]).all():raise ValueError('basin climate calculation overflow')
            return float(area),float(q)
        while elapsed<years:
            i=int(np.searchsorted(self.volumes,v,side='right')-1)
            exact=(v==self.volumes[i])
            if exact:
                left,right=segment(i-1),segment(i)
                # At a geometric kink, opposite flow directions leave the
                # surface area unresolved; do not silently select one.
                if left is not None and right is not None:
                    if left[1]>0 and right[1]>0:chosen=i
                    elif left[1]<0 and right[1]<0:chosen=i-1
                    elif left[1]==0 and right[1]==0:chosen=i
                    else:status='ambiguous-area-transition';break
                elif left is None and right is not None:
                    if right[1]<0:
                        status='below-survey' if i==0 else 'secondary-basin';break
                    chosen=i
                elif right is None and left is not None:
                    if left[1]>0:
                        status='survey-stage-limit' if i==len(self.volumes)-1 else 'secondary-basin';break
                    chosen=i-1
                else:
                    status='secondary-basin';break
            else:
                chosen=i
                if segment(chosen) is None:status='secondary-basin';break
            area,q=segment(chosen)
            remaining=years-elapsed
            if q==0:
                dt=remaining;reached=False
            else:
                boundary=self.volumes[chosen+1] if q>0 else self.volumes[chosen]
                available_time=abs((boundary-v)/q)
                dt=min(remaining,available_time);reached=available_time<=remaining
                if dt<=0 or elapsed+dt==elapsed:raise ValueError('basin climate timestep lost precision')
            with np.errstate(over='ignore',invalid='ignore'):
                inflow+=inflow_m3_per_year*dt
                rain+=precipitation_m_per_year*area*dt
                evap+=evaporation_m_per_year*area*dt
                v=float(boundary if q!=0 and reached else v+q*dt)
                elapsed+=dt
            if not np.isfinite([v,elapsed,inflow,rain,evap]).all():raise ValueError('basin climate budget overflow')
        residual=volume_m3+inflow+rain-evap-v
        if not np.isclose(residual,0.,rtol=0.,atol=1e-10*max(1.,volume_m3+inflow+rain)):
            raise RuntimeError('basin climate water budget did not balance')
        return BasinClimateStep(self.state(v),float(elapsed),float(inflow),float(rain),float(evap),status)
