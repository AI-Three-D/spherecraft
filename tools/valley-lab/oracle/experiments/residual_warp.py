"""Experimental world-anchored displacement of an erosion residual.

This is a non-physical visual control, not a production erosion algorithm.
It leaves the supplied broad input in place, does not create water, and uses
only a bounded source neighbourhood. Cross-projection and LOD continuity,
waterline geometry between samples, and the altered drainage are not solved.
"""
import numpy as np
from scipy.ndimage import distance_transform_edt,gaussian_filter,map_coordinates

from forcing import field
from world_anchor_inputs import world_field


def _smooth01(value):
    value=np.clip(value,0.,1.)
    return value*value*(3.-2.*value)


def displacement(terrain,amplitude_m,wavelength_m,seed=87231):
    """Return south/east metre offsets at fixed world positions."""
    if not np.isfinite([amplitude_m,wavelength_m]).all() or amplitude_m<0 or wavelength_m<=0:
        raise ValueError('invalid displacement settings')
    rows,cols=terrain.base.shape
    yy,xx=np.indices((rows,cols),dtype=float)
    meta=getattr(terrain,'meta',{})
    origin=np.asarray(meta.get('originSouthEastM',(0.,0.)),dtype=float)
    if origin.shape!=(2,) or not np.isfinite(origin).all():raise ValueError('invalid world origin')
    x=(xx-(cols-1)/2)*terrain.dx+origin[1]
    y=(yy-(rows-1)/2)*terrain.dx+origin[0]
    if all(k in meta for k in ('lat','lon','radius')):
        lat,lon=np.deg2rad([meta['lat'],meta['lon']]);radius=float(meta['radius'])
        if not np.isfinite([lat,lon,radius]).all() or radius<=0:raise ValueError('invalid spherical coordinates')
        center=np.array([np.cos(lat)*np.cos(lon),np.sin(lat),np.cos(lat)*np.sin(lon)])
        east=np.array([-np.sin(lon),0.,np.cos(lon)])
        south=np.array([np.sin(lat)*np.cos(lon),-np.cos(lat),np.sin(lat)*np.sin(lon)])
        direction=center[:,None,None]+east[:,None,None]*(x/radius)+south[:,None,None]*(y/radius)
        direction/=np.linalg.norm(direction,axis=0)
        vector=np.stack([world_field(x,y,meta,wavelength_m,seed+i*17) for i in range(3)])
        vector-=direction*np.sum(vector*direction,axis=0)
        moved=direction+vector*(amplitude_m/radius)
        denom=np.einsum('ijk,i->jk',moved,center)
        if np.any(denom<=0):raise ValueError('displacement leaves the local projection')
        east_m=radius*np.einsum('ijk,i->jk',moved,east)/denom
        south_m=radius*np.einsum('ijk,i->jk',moved,south)/denom
        return south_m-y,east_m-x
    if any(k in meta for k in ('lat','lon','radius')):raise ValueError('incomplete spherical coordinates')
    return amplitude_m*field(x,y,wavelength_m,seed),amplitude_m*field(x,y,wavelength_m,seed+17)


def _warp_change(terrain,component,amplitude_m,wavelength_m):
    dy,dx=displacement(terrain,amplitude_m,wavelength_m)
    max_displacement=float(np.max(np.hypot(dy,dx)))
    if max_displacement>2*amplitude_m+1e-6:raise ValueError('displacement exceeds the supported neighbourhood')
    dy_y,dy_x=np.gradient(dy,terrain.dx);dx_y,dx_x=np.gradient(dx,terrain.dx)
    jacobian=(1+dy_y)*(1+dx_x)-dy_x*dx_y
    if np.min(jacobian)<=0:raise ValueError('displacement folds the local surface')
    rows,cols=component.shape;yy,xx=np.indices(component.shape,dtype=float)
    # The boundary support covers the largest possible displacement plus
    # interpolation, and the water taper covers this support near wet cells.
    support=2*amplitude_m+2*terrain.dx
    rim=np.minimum.reduce((yy,xx,rows-1-yy,cols-1-xx))*terrain.dx
    shore=distance_transform_edt(~terrain.water,sampling=terrain.dx) if terrain.water.any() else np.full(component.shape,np.inf)
    weight=_smooth01((np.minimum(rim,shore)-terrain.dx)/max(support,terrain.dx))
    shifted=map_coordinates(component,[yy+dy/terrain.dx,xx+dx/terrain.dx],order=1,mode='nearest',prefilter=False)
    change=(shifted-component)*weight
    return change,{'maxDisplacementM':max_displacement,'minimumJacobian':float(np.min(jacobian)),
                   'guardSupportM':float(support)}


def warp_residual(terrain,eroded,*,amplitude_m=384.,wavelength_m=1800.):
    h=np.asarray(eroded,dtype=float)
    if h.shape!=terrain.base.shape or not np.isfinite(h).all():raise ValueError('invalid eroded input')
    change,details=_warp_change(terrain,h-terrain.base,amplitude_m,wavelength_m)
    result=h+change
    terrain.constrain(result)
    details['maxResidualAdjustmentM']=float(np.max(np.abs(result-h)))
    return terrain.finish(result),details


def prepare_relief(terrain,*,amplitude_m=384.,wavelength_m=1800.,retained_scale_m=1000.):
    """Propose a bounded terrain-building input before a separate erosion run.

    Gaussian support and water guards are local-window controls. The result
    is not integrated into the game or a shared planet parent.
    """
    if not np.isfinite(retained_scale_m) or retained_scale_m<=0:raise ValueError('invalid retained scale')
    # Lake and sea beds are not part of the landform being filtered. A deep
    # lake must not drag the surrounding land down through the low pass.
    land=(~terrain.water).astype(float)
    weights=gaussian_filter(land,retained_scale_m/terrain.dx,mode='nearest',truncate=3.)
    total=gaussian_filter(terrain.base*land,retained_scale_m/terrain.dx,mode='nearest',truncate=3.)
    broad=np.divide(total,weights,out=terrain.base.copy(),where=weights>1e-12)
    detail=np.where(terrain.water,0.,terrain.base-broad)
    change,details=_warp_change(terrain,detail,amplitude_m,wavelength_m)
    result=terrain.base+change;terrain.constrain(result)
    details['maxInputAdjustmentM']=float(np.max(np.abs(result-terrain.base)))
    details['retainedScaleM']=float(retained_scale_m)
    return terrain.finish(result),details
