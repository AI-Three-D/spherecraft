"""Experimental bend-driven bank incision on an explicit raster flow graph.

This is a local shaping control, not a complete erosion teacher. The caller
owns the flow graph and discharge. Removed material is reported, not deposited
or exported by this function; an actual teacher must route that sediment.
"""
from dataclasses import dataclass

import numpy as np

from flow_partition import _validated


@dataclass(frozen=True)
class LateralCut:
    height: np.ndarray
    removed_m3: np.ndarray


def lateral_cut(terrain, height, receivers, discharge, years, *, coefficient_per_year,
                reference_runoff_m_per_year, minimum_area_m2, active_depth_m, max_cut_m):
    h=np.asarray(height,dtype=float);q=np.asarray(discharge,dtype=float)
    if h.shape!=terrain.base.shape or not np.isfinite(h).all() or q.shape!=h.shape:
        raise ValueError('lateral terrain and discharge must match the teacher grid')
    if (not np.array_equal(h[~terrain.active],terrain.base[~terrain.active]) or
        np.any(h[terrain.active]<terrain.floor[terrain.active]) or np.any(h[terrain.active]>terrain.ceiling[terrain.active])):
        raise ValueError('lateral input violates fixed beds or terrain bounds')
    settings=np.asarray([years,coefficient_per_year,reference_runoff_m_per_year,minimum_area_m2,active_depth_m,max_cut_m],dtype=float)
    if (not np.isfinite(settings).all() or years<=0 or coefficient_per_year<0 or reference_runoff_m_per_year<=0 or
        minimum_area_m2<0 or active_depth_m<0 or max_cut_m<0):
        raise ValueError('invalid lateral erosion settings')
    edges,_=_validated(receivers,q)
    rows,cols=h.shape;n=h.size;surface=np.where(terrain.water,terrain.level,h).ravel()
    active=terrain.active.ravel();flat_q=q.ravel();sources=np.flatnonzero((edges>=0)&active)
    dest=edges[sources]
    if np.any(surface[dest]>=surface[sources]):raise ValueError('dry lateral receivers must descend')
    highest=np.zeros(n);np.maximum.at(highest,dest,flat_q[sources])
    donor=np.full(n,n,dtype=np.int64)
    np.minimum.at(donor,dest[flat_q[sources]==highest[dest]],sources[flat_q[sources]==highest[dest]])
    cells=np.flatnonzero(active&(edges>=0)&(donor<n)&(flat_q/reference_runoff_m_per_year>minimum_area_m2))
    if not cells.size:return LateralCut(h.copy(),np.zeros(h.shape))
    up=donor[cells];down=edges[cells]
    cy,cx=np.divmod(cells,cols);uy,ux=np.divmod(up,cols);dy,dx=np.divmod(down,cols)
    in_y,in_x=cy-uy,cx-ux;out_y,out_x=dy-cy,dx-cx
    length_in=np.hypot(in_y,in_x);length_out=np.hypot(out_y,out_x)
    turn=in_x*out_y-in_y*out_x
    curvature=np.abs(turn)/(length_in*length_out*.5*(length_in+length_out)*terrain.dx)
    # The outer bank lies on the opposite side of the turn.
    bank_x=cx+np.rint(np.sign(turn)*out_y/length_out).astype(int)
    bank_y=cy-np.rint(np.sign(turn)*out_x/length_out).astype(int)
    valid=(turn!=0)&(bank_y>=0)&(bank_y<rows)&(bank_x>=0)&(bank_x<cols)
    bank=np.clip(bank_y,0,rows-1)*cols+np.clip(bank_x,0,cols-1)
    valid &= active[bank]
    slope=np.maximum((surface[cells]-surface[down])/(terrain.dx*length_out),0.)
    effective_area=np.maximum(flat_q[cells]/reference_runoff_m_per_year-minimum_area_m2,0.)
    with np.errstate(over='ignore',invalid='ignore'):
        proposed=years*coefficient_per_year*effective_area*slope*curvature*active_depth_m/terrain.dx
    if not np.isfinite(proposed).all():raise ValueError('lateral erosion overflow')
    floor=terrain.floor.ravel();room=np.maximum(h.ravel()[bank]-np.maximum(h.ravel()[cells],floor[bank]),0.)
    cut=np.where(valid,np.minimum(np.minimum(proposed,room),max_cut_m),0.)
    removal=np.zeros(n);np.maximum.at(removal,bank,cut)
    result=h.copy().ravel();result-=removal
    np.maximum(result,terrain.floor.ravel(),out=result,where=active)
    removed=np.maximum(h.ravel()-result,0.)*terrain.dx**2
    if not np.isfinite(result).all() or not np.isfinite(removed).all():raise ValueError('lateral erosion overflow')
    return LateralCut(result.reshape(h.shape),removed.reshape(h.shape))
