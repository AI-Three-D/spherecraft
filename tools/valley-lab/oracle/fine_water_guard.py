"""Apply caller-supplied wet-bed and dry-floor constraints at sample points.

This does not infer a water mask or guarantee continuity between samples.
A separate water authority supplies the mask and floors for each output grid.
"""
import heapq
import numpy as np


def constrain_fine(before,after,wet,dry_floor):
    before=np.asarray(before,dtype=float);after=np.asarray(after,dtype=float)
    wet=np.asarray(wet)
    floor=np.asarray(dry_floor,dtype=float)
    if (before.ndim!=2 or after.shape!=before.shape or wet.shape!=before.shape or floor.shape!=before.shape or
        wet.dtype.kind!='b' or not np.isfinite(before).all() or not np.isfinite(after).all() or np.isinf(floor).any()):
        raise ValueError('fine water constraints require matching finite heights, boolean water, and finite or NaN floors')
    result=after.copy()
    constrained=(~wet)&np.isfinite(floor)
    minimum=np.minimum(before[constrained],floor[constrained])
    result[constrained]=np.maximum(result[constrained],minimum)
    result[wet]=before[wet]
    return result


def _correction_edges(applied,spacing,max_grade):
    rows,cols=applied.shape;unresolved=0;maximum=0.
    for dy,dx in ((1,0),(0,1),(1,1),(1,-1)):
        ay=slice(max(0,-dy),min(rows,rows-dy));by=slice(max(0,dy),min(rows,rows+dy))
        ax=slice(max(0,-dx),min(cols,cols-dx));bx=slice(max(0,dx),min(cols,cols+dx))
        grade=np.abs(applied[ay,ax]-applied[by,bx])/(spacing*np.hypot(dy,dx))
        unresolved+=int(np.count_nonzero(grade>max_grade+1e-9))
        if grade.size:maximum=max(maximum,float(grade.max()))
    return unresolved,maximum


def graded_fine_guard(before,after,wet,dry_floor,spacing,*,max_correction_grade=.5,strict=False):
    """Spread required dry-floor corrections without raising the input land.

    The grade bounds changes introduced by this guard, not total terrain
    slope. A fixed wet bed or insufficient room below the input can make the
    bound impossible; report those edges and optionally reject the result.
    The finite reach in the returned report is needed as a tile halo.
    """
    if not np.isfinite([spacing,max_correction_grade]).all() or spacing<=0 or max_correction_grade<=0 or not isinstance(strict,bool):
        raise ValueError('invalid graded guard settings')
    before=np.asarray(before,dtype=float);after=np.asarray(after,dtype=float);wet=np.asarray(wet)
    target=constrain_fine(before,after,wet,dry_floor)
    signed=target-after;rows,cols=before.shape
    positive_required=np.maximum(signed,0.);negative_required=np.maximum(-signed,0.)
    positive_capacity=np.maximum(before-after,0.);negative_capacity=np.maximum(after-before,0.)
    positive_capacity[wet]=positive_required[wet];negative_capacity[wet]=negative_required[wet]
    offsets=((-1,0),(1,0),(0,-1),(0,1),(-1,-1),(-1,1),(1,-1),(1,1))
    def spread(required,capacity):
        correction=required.copy()
        queue=[(-float(correction[y,x]),int(y),int(x)) for y,x in np.argwhere(correction>0.)]
        heapq.heapify(queue)
        while queue:
            neg,y,x=heapq.heappop(queue);value=-neg
            if value<correction[y,x]-1e-12:continue
            for dy,dx in offsets:
                yy,xx=y+dy,x+dx
                if not (0<=yy<rows and 0<=xx<cols):continue
                proposal=value-max_correction_grade*spacing*np.hypot(dy,dx)
                accepted=min(proposal,capacity[yy,xx])
                if accepted>correction[yy,xx]+1e-12:
                    correction[yy,xx]=accepted;heapq.heappush(queue,(-accepted,yy,xx))
        return correction
    positive=spread(positive_required,positive_capacity)
    negative=spread(negative_required,negative_capacity)
    result=after+positive-negative;result[wet]=before[wet]
    applied=result-after;unresolved,maximum=_correction_edges(applied,spacing,max_correction_grade)
    info={'unresolvedCorrectionEdges':unresolved,'maxCorrectionGrade':maximum,
          'supportM':float(np.max(np.abs(signed))/max_correction_grade) if signed.size else 0.,
          'changedSamples':int(np.count_nonzero(np.abs(applied)>1e-9))}
    if strict and unresolved:raise ValueError('fixed water or terrain prevents the requested correction grade')
    return result,info


def guarded_tile(before,after,wet,dry_floor,spacing,bounds,*,max_delta_m,max_correction_grade=.5,strict=True):
    """Guard a tile with a caller-provided global bound on the teacher delta.

    The input arrays must include a complete halo. The global bound must also
    hold outside those arrays; this function can only verify supplied samples.
    It rejects missing halo rather than assuming anything about unseen land.
    """
    before=np.asarray(before,dtype=float);after=np.asarray(after,dtype=float);wet=np.asarray(wet);floor=np.asarray(dry_floor,dtype=float)
    if (before.ndim!=2 or after.shape!=before.shape or wet.shape!=before.shape or floor.shape!=before.shape or
        not np.isfinite(before).all() or not np.isfinite(after).all() or wet.dtype.kind!='b' or np.isinf(floor).any()):
        raise ValueError('invalid tile fields')
    if (not np.isfinite([spacing,max_delta_m,max_correction_grade]).all() or spacing<=0 or max_delta_m<0 or max_correction_grade<=0 or
        not isinstance(strict,bool)):
        raise ValueError('invalid tile guard settings')
    if not isinstance(bounds,(tuple,list)) or len(bounds)!=4 or any(not isinstance(v,(int,np.integer)) or isinstance(v,(bool,np.bool_)) for v in bounds):
        raise ValueError('invalid tile bounds')
    y0,y1,x0,x1=map(int,bounds);rows,cols=before.shape
    if not (0<=y0<y1<=rows and 0<=x0<x1<=cols):raise ValueError('invalid tile bounds')
    if np.any(np.abs(after-before)>max_delta_m+1e-9):raise ValueError('teacher delta exceeds the supplied global bound')
    halo=int(np.ceil(max_delta_m/(max_correction_grade*spacing)))+2
    if min(y0,x0,rows-y1,cols-x1)<halo:raise ValueError('tile lacks the required correction halo')
    source=np.s_[y0-halo:y1+halo,x0-halo:x1+halo]
    guarded,info=graded_fine_guard(before[source],after[source],wet[source],floor[source],spacing,
                                   max_correction_grade=max_correction_grade,strict=False)
    # Include one neighbour around the output so adjacent tile seams are
    # checked as well as interior edges.
    collar=np.s_[halo-1:halo+(y1-y0)+1,halo-1:halo+(x1-x0)+1]
    unresolved,maximum=_correction_edges((guarded-after[source])[collar],spacing,max_correction_grade)
    if strict and unresolved:raise ValueError('fixed water or terrain prevents the requested tile correction grade')
    crop=np.s_[halo:halo+(y1-y0),halo:halo+(x1-x0)]
    return guarded[crop].copy(),{'haloCells':halo,'globalSupportBoundM':max_delta_m/max_correction_grade,
        'unresolvedCorrectionEdges':unresolved,'maxCorrectionGrade':maximum,'sourceUnresolvedEdges':info['unresolvedCorrectionEdges']}
