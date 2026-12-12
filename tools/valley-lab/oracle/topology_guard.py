"""Constrain a terrain proposal to preserve the input's sampled D8 ordering.

This conservative guard preserves the sign of every neighbouring surface
height comparison after float32 export, including comparisons with supplied
water stages. It does not choose routes, solve water, prove between-sample
continuity or make the proposed terrain physically eroded.
"""
import numpy as np


def _pairs(shape,dy,dx):
    rows,cols=shape
    return (np.s_[max(0,-dy):min(rows,rows-dy),max(0,-dx):min(cols,cols-dx)],
            np.s_[max(0,dy):min(rows,rows+dy),max(0,dx):min(cols,cols+dx)])


def preserve_d8_order(terrain, proposed):
    candidate=np.asarray(proposed,dtype=float);base=terrain.base
    if candidate.shape!=base.shape or not np.isfinite(candidate).all():
        raise ValueError('proposal must be a finite grid matching the terrain')
    surface=np.where(terrain.water,terrain.level,base)
    with np.errstate(over='ignore',invalid='ignore'):
        f32=surface.astype(np.float32)
        upward=np.nextafter(f32,np.float32(np.inf)).astype(float)-f32.astype(float)
        downward=f32.astype(float)-np.nextafter(f32,np.float32(-np.inf)).astype(float)
    if not np.isfinite(f32).all():raise ValueError('input surface exceeds float32 range')
    # Leave enough margin for float32 rounding on both cells. Near equal
    # neighbours are held fixed rather than assigned an arbitrary direction.
    ulp=np.maximum(upward,downward)
    cap=np.full(base.shape,np.inf)
    for dy in (-1,0,1):
        for dx in (-1,0,1):
            if not (dy or dx):continue
            source,dest=_pairs(base.shape,dy,dx)
            gap=np.maximum(0.,np.abs(surface[source]-surface[dest])-2*(ulp[source]+ulp[dest]))
            np.minimum(cap[source],.25*gap,out=cap[source])
    delta=np.clip(candidate-base,-cap,cap)
    result=base+delta;terrain.constrain(result)
    with np.errstate(over='ignore',invalid='ignore'):
        output=np.where(terrain.water,terrain.level,result).astype(np.float32)
    if not np.isfinite(output).all():raise ValueError('guarded surface exceeds float32 range')
    for dy,dx in ((0,1),(1,-1),(1,0),(1,1)):
        source,dest=_pairs(base.shape,dy,dx)
        original=np.sign(f32[source].astype(float)-f32[dest].astype(float))
        changed=np.sign(output[source].astype(float)-output[dest].astype(float))
        if np.any(original!=changed):raise RuntimeError('sampled terrain ordering changed after float32 export')
    return result
