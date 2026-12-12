"""World-anchored, overlapping real-terrain detail as an offline control.

This example-based generator does not calculate physical erosion, publish
water or certify the source terrain. The caller supplies real DEM detail and
must apply its own drainage and shoreline constraints.
"""
import numpy as np
from scipy.ndimage import map_coordinates


def _smooth(value):
    t=np.clip(value,0.,1.);return t*t*t*(t*(t*6.-15.)+10.)


def _weights(coordinate,tile,blend):
    owner=np.floor(coordinate/tile).astype(np.int64);offset=coordinate-owner*tile
    low=offset<blend;high=offset>tile-blend
    neighbour=owner+np.where(low,-1,1)
    other=np.where(low,1.-_smooth((offset+blend)/(2*blend)),
                   np.where(high,_smooth((offset-tile+blend)/(2*blend)),0.))
    return ((owner,1.-other),(neighbour,other))


def _choice(y,x,seed,count):
    value=((int(y)*0x9E3779B1)^(int(x)*0x85EBCA77)^int(seed))&0xffffffff
    value^=value>>16;value=(value*0x7FEB352D)&0xffffffff
    value^=value>>15;value=(value*0x846CA68B)&0xffffffff;value^=value>>16
    return value%count,(value>>9)%4,bool((value>>15)&1)


def quilt(x,y,patches,*,spacing=64.,tile_cells=96,blend_cells=16,seed=9217):
    """Evaluate overlapping canonical DEM tiles at shared planar positions."""
    x,y=np.broadcast_arrays(np.asarray(x,dtype=float),np.asarray(y,dtype=float))
    side=tile_cells+2*blend_cells+1
    if (not patches or any(np.asarray(p).shape!=(side,side) or not np.isfinite(p).all() for p in patches) or
        not np.isfinite(x).all() or not np.isfinite(y).all() or not np.isfinite(spacing) or spacing<=0 or
        not isinstance(tile_cells,int) or not isinstance(blend_cells,int) or tile_cells<=2*blend_cells or blend_cells<=0):
        raise ValueError('invalid example quilt')
    shape=x.shape;x=x.ravel()/spacing;y=y.ravel()/spacing;out=np.zeros(x.size)
    for ty,wy in _weights(y,tile_cells,blend_cells):
        for tx,wx in _weights(x,tile_cells,blend_cells):
            weight=wy*wx;active=np.flatnonzero(weight>0)
            if not active.size:continue
            keys=np.column_stack((ty[active],tx[active]))
            for key in np.unique(keys,axis=0):
                selected=active[np.all(keys==key,axis=1)];ky,kx=map(int,key)
                index,turns,flip=_choice(ky,kx,seed,len(patches));patch=np.rot90(patches[index],turns)
                if flip:patch=np.fliplr(patch)
                iy=y[selected]-ky*tile_cells+blend_cells;ix=x[selected]-kx*tile_cells+blend_cells
                out[selected]+=weight[selected]*map_coordinates(patch,(iy,ix),order=1,mode='nearest',prefilter=False)
    return out.reshape(shape)


def spherical_detail(grid,meta,patches):
    """Blend three globally anchored planar quilts on the supplied sphere."""
    if any(key not in meta for key in ('lat','lon','radius')):raise ValueError('spherical projection metadata is required')
    lat,lon=np.deg2rad([meta['lat'],meta['lon']]);radius=float(meta['radius'])
    origin=np.asarray(meta.get('originSouthEastM',[0.,0.]),dtype=float)
    if not np.isfinite([lat,lon,radius]).all() or radius<=0 or origin.shape!=(2,) or not np.isfinite(origin).all():
        raise ValueError('invalid spherical projection')
    rows,cols=grid.base.shape;yy,xx=np.indices((rows,cols),dtype=float)
    east_m=(xx-(cols-1)/2)*grid.dx+origin[1];south_m=(yy-(rows-1)/2)*grid.dx+origin[0]
    center=np.array([np.cos(lat)*np.cos(lon),np.sin(lat),np.cos(lat)*np.sin(lon)])
    east=np.array([-np.sin(lon),0.,np.cos(lon)])
    south=np.array([np.sin(lat)*np.cos(lon),-np.cos(lat),np.sin(lat)*np.sin(lon)])
    direction=center[:,None,None]+east[:,None,None]*(east_m/radius)+south[:,None,None]*(south_m/radius)
    direction/=np.linalg.norm(direction,axis=0);position=direction*radius
    weight=np.abs(direction)**4;weight/=weight.sum(axis=0)
    return (weight[0]*quilt(position[2],position[1],patches,spacing=grid.dx,seed=9217)+
            weight[1]*quilt(position[0],position[2],patches,spacing=grid.dx,seed=9239)+
            weight[2]*quilt(position[0],position[1],patches,spacing=grid.dx,seed=9281))
