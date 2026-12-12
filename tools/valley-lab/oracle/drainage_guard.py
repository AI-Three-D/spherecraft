"""Preserve one caller-supplied downhill path through a terrain proposal.

This solves discrete ordering constraints in the float32 output domain. Every
active cell that had a downhill neighbour must supply a descending receiver;
the result keeps that edge descending while respecting fixed beds and bounded
changes. No water, river geometry or continuous terrain is inferred.
"""
import numpy as np

from flow_partition import _validated


def preserve_drainage(terrain, proposed, receivers, *, max_change_m, minimum_drop_fraction=.25):
    base=terrain.base;proposal=np.asarray(proposed,dtype=float)
    if (proposal.shape!=base.shape or not np.isfinite(proposal).all() or
        not np.isfinite(max_change_m) or max_change_m<=0 or not np.isfinite(minimum_drop_fraction) or
        not 0<=minimum_drop_fraction<=1):
        raise ValueError('proposal and finite positive change bound are required')
    edges,_=_validated(receivers,np.zeros(base.shape))
    active=terrain.active.ravel();edges[~active]=-1
    surface=np.where(terrain.water,terrain.level,base)
    with np.errstate(over='ignore',invalid='ignore'):
        reference=surface.astype(np.float32).ravel()
        lower=np.maximum(terrain.floor,base-max_change_m).astype(np.float32).ravel()
        upper=np.minimum(terrain.ceiling,base+max_change_m).astype(np.float32).ravel()
        wanted=proposal.astype(np.float32).ravel()
    if not all(np.isfinite(a).all() for a in (reference,lower,upper,wanted)):
        raise ValueError('terrain and change bounds must fit float32')
    lower[~active]=reference[~active];upper[~active]=reference[~active]
    source=np.flatnonzero(edges>=0);destination=edges[source]
    if np.any(reference[source]<=reference[destination]):
        raise ValueError('every supplied dry receiver must descend in float32')
    drops=np.zeros(len(edges),dtype=float)
    drops[source]=(reference[source].astype(float)-reference[destination].astype(float))*minimum_drop_fraction
    rows,cols=base.shape;has_lower=np.zeros(base.shape,dtype=bool);field=reference.reshape(base.shape)
    for dy in (-1,0,1):
        for dx in (-1,0,1):
            if not (dy or dx):continue
            sy,sx=slice(max(0,-dy),min(rows,rows-dy)),slice(max(0,-dx),min(cols,cols-dx))
            ty,tx=slice(max(0,dy),min(rows,rows+dy)),slice(max(0,dx),min(cols,cols+dx))
            has_lower[sy,sx]|=field[ty,tx]<field[sy,sx]
    if np.any(active&has_lower.ravel()&(edges<0)):
        raise ValueError('receiver graph omits an available downhill path')
    order=np.argsort(reference,kind='stable')
    # Upstream ceilings limit how high their receivers may be. Because the
    # original float32 terrain is feasible, these bounds cannot contradict it.
    for cell in order[::-1]:
        dest=edges[cell]
        if dest<0:continue
        bound=float(upper[cell])-drops[cell];limit=np.float32(bound)
        if float(limit)>bound:limit=np.nextafter(limit,np.float32(-np.inf))
        if limit>=upper[cell]:limit=np.nextafter(upper[cell],np.float32(-np.inf))
        if limit<upper[dest]:
            if not active[dest]:raise ValueError('fixed downstream stage conflicts with terrain bounds')
            upper[dest]=limit
    if np.any(upper<lower):raise ValueError('drainage constraints conflict with terrain bounds')
    output=np.clip(wanted,lower,upper)
    # With downstream heights chosen first, raise a cell only as far as its
    # already chosen receiver requires; the propagated ceiling guarantees fit.
    for cell in order:
        dest=edges[cell]
        if dest<0:continue
        bound=float(output[dest])+drops[cell];minimum=np.float32(bound)
        if float(minimum)<bound:minimum=np.nextafter(minimum,np.float32(np.inf))
        if minimum<=output[dest]:minimum=np.nextafter(output[dest],np.float32(np.inf))
        if output[cell]<minimum:output[cell]=minimum
        if output[cell]>upper[cell]:raise RuntimeError('drainage projection exceeded a propagated ceiling')
    result=base.copy().ravel();result[active]=output[active].astype(float)
    result=result.reshape(base.shape);terrain.constrain(result)
    with np.errstate(over='ignore',invalid='ignore'):
        check=np.where(terrain.water,terrain.level,result).astype(np.float32).ravel()
    final_drop=check[source].astype(float)-check[destination].astype(float)
    if not np.isfinite(check).all() or np.any(final_drop<=0) or np.any(final_drop<drops[source]):
        raise RuntimeError('float32 drainage path was not preserved')
    return result
