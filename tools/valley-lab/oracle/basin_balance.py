"""Propose climate-aware basin states on an explicit rectangular terrain.

The result is a diagnostic graph and per-basin water budget. It never edits
height, water masks or stages, and it does not publish a lake or river. Wet
input cells are caller-owned terminals; their outlets and storage must come
from a higher authority. Spatial sampling, sediment, infiltration and time to
fill are outside this steady-state control.
"""
import heapq

import numpy as np


def _field(value, shape, name, *, nonnegative=False):
    a=np.asarray(value,dtype=float)
    if a.ndim==0:a=np.full(shape,a,dtype=float)
    if a.shape!=shape or not np.isfinite(a).all() or (nonnegative and np.any(a<0)):
        raise ValueError(f'{name} must be a finite matching field'+(' with nonnegative values' if nonnegative else ''))
    return a


def propose_basins(height, spacing, runoff, lake_net_evaporation, *, water=None, water_level=None,
                   outlets=None, inflow=0., minimum_depth_m=.5):
    h=np.asarray(height,dtype=float)
    if h.ndim!=2 or min(h.shape)<3 or not np.isfinite(h).all(): raise ValueError('height must be a finite 2D grid')
    if not np.isfinite([spacing,minimum_depth_m]).all() or spacing<=0 or minimum_depth_m<0:
        raise ValueError('invalid spacing or depression threshold')
    shape=h.shape;rows,cols=shape;n=h.size
    wet=np.zeros(shape,dtype=bool) if water is None else np.asarray(water,dtype=bool)
    out=np.zeros(shape,dtype=bool) if outlets is None else np.asarray(outlets,dtype=bool)
    if wet.shape!=shape or out.shape!=shape: raise ValueError('water and outlets must match the terrain')
    level=np.full(shape,np.nan) if water_level is None else np.broadcast_to(np.asarray(water_level,dtype=float),shape)
    if not np.isfinite(level[wet]).all() or np.any(h[wet]>level[wet]):raise ValueError('invalid supplied water stage')
    with np.errstate(over='ignore',invalid='ignore'):
        rain=_field(runoff,shape,'runoff',nonnegative=True)*spacing**2
        evap=_field(lake_net_evaporation,shape,'lake net evaporation')*spacing**2
    if not np.isfinite(rain).all() or not np.isfinite(evap).all():raise ValueError('climate volume overflow')
    incoming=_field(inflow,shape,'inflow',nonnegative=True)
    surface=np.where(wet,level,h).ravel()
    wet_flat,out_flat=wet.ravel(),out.ravel()
    seen=np.zeros(n,dtype=bool);filled=np.full(n,np.inf);parent=np.full(n,-1,dtype=np.int64)
    order=[];heap=[]
    roots=np.flatnonzero(wet_flat|out_flat)
    closed_root=None
    if not roots.size:
        # A routing seed is not an actual outlet or an authored body of water.
        # Keep its unresolved inflow visible to the caller.
        closed_root=int(np.argmin(surface));roots=np.array([closed_root])
    for c in roots:
        seen[c]=True;filled[c]=surface[c];heapq.heappush(heap,(filled[c],int(c)))
    offsets=((-1,-1),(-1,0),(-1,1),(0,-1),(0,1),(1,-1),(1,0),(1,1))
    def neighbours(c):
        y,x=divmod(int(c),cols)
        for dy,dx in offsets:
            yy,xx=y+dy,x+dx
            if 0<=yy<rows and 0<=xx<cols:yield yy*cols+xx
    while heap:
        _,c=heapq.heappop(heap);order.append(c)
        for dest in neighbours(c):
            if seen[dest]:continue
            seen[dest]=True;filled[dest]=max(surface[dest],filled[c]);parent[dest]=c
            heapq.heappush(heap,(filled[dest],dest))
    if len(order)!=n:raise RuntimeError('terrain graph is disconnected')
    rank=np.empty(n,dtype=np.int64);rank[np.asarray(order)]=np.arange(n)
    candidate=(~wet_flat)&(~out_flat)&((filled-surface)>minimum_depth_m)
    component=np.full(n,-1,dtype=np.int64);groups=[]
    for seed in np.flatnonzero(candidate):
        if component[seed]>=0:continue
        index=len(groups);component[seed]=index;stack=[int(seed)];cells=[]
        while stack:
            c=stack.pop();cells.append(c)
            for dest in neighbours(c):
                if candidate[dest] and component[dest]<0 and filled[dest]==filled[c]:
                    component[dest]=index;stack.append(dest)
        groups.append(np.asarray(cells,dtype=np.int64))
    node_of=np.arange(n,dtype=np.int64)
    for i,cells in enumerate(groups):node_of[cells]=n+i
    total=n+len(groups);receiver=np.full(total,-1,dtype=np.int64)
    discharge=np.zeros(total);active=np.zeros(total,dtype=bool)
    rain_flat,evap_flat,in_flat=rain.ravel(),evap.ravel(),incoming.ravel()
    for c in range(n):
        if component[c]>=0:continue
        active[c]=True
        discharge[c]=in_flat[c]+(0. if wet_flat[c] else rain_flat[c])
        if not wet_flat[c] and not out_flat[c] and parent[c]>=0:receiver[c]=node_of[parent[c]]
    group_data=[]
    for i,cells in enumerate(groups):
        node=n+i;active[node]=True;discharge[node]=in_flat[cells].sum()
        candidates=[int(parent[c]) for c in cells if parent[c]>=0 and component[parent[c]]!=i]
        if candidates:receiver[node]=node_of[min(candidates,key=lambda c:(rank[c],c))]
        group_data.append({'cells':cells,'spill':float(filled[cells[0]])})
    indegree=np.bincount(receiver[active & (receiver>=0)],minlength=total)
    queue=list(np.flatnonzero(active & (indegree==0)));read=0
    reports=[]
    while read<len(queue):
        c=int(queue[read]);read+=1;dest=int(receiver[c]);q=float(discharge[c])
        if not np.isfinite(q):raise ValueError('basin discharge overflow')
        if c>=n:
            group=group_data[c-n];cells=group['cells'];net=float(evap_flat[cells].sum());full=q-net
            if not np.isfinite([net,full]).all():raise ValueError('basin water budget overflow')
            if full>0:
                released=full;state='overflow';stage=group['spill'];wet_count=len(cells);band_count=0;band_share=None
                dry_runoff=0.;actual_evap=net
            else:
                released=0.;state='terminal';stage=None;wet_count=0;band_count=0;band_share=None
                available=q+float(rain_flat[cells].sum())
                submerged_runoff=0.;actual_evap=0.
                sorted_cells=cells[np.argsort(surface[cells],kind='stable')]
                j=0
                while j<len(sorted_cells):
                    if available<=0:break
                    k=j+1
                    while k<len(sorted_cells) and surface[sorted_cells[k]]==surface[sorted_cells[j]]:k+=1
                    band=sorted_cells[j:k]
                    demand=float((rain_flat[band]+evap_flat[band]).sum())
                    stage=float(surface[band[0]])
                    if demand>0 and available<demand:
                        # Equal-height samples do not identify which pixels
                        # are wet; expose only an unresolved area fraction.
                        band_count=len(band);band_share=available/demand
                        submerged_runoff+=band_share*float(rain_flat[band].sum())
                        actual_evap+=band_share*float(evap_flat[band].sum())
                        break
                    available-=demand;wet_count+=len(band)
                    submerged_runoff+=float(rain_flat[band].sum())
                    actual_evap+=float(evap_flat[band].sum());j=k
                dry_runoff=float(rain_flat[cells].sum())-submerged_runoff
            residual=q+dry_runoff-actual_evap-released
            if abs(residual) > 1e-10*max(1.,abs(q)+abs(dry_runoff)+abs(actual_evap)+abs(released)):
                raise RuntimeError('basin water budget did not balance')
            reports.append({'id':c-n,'cells':len(cells),'spillM':group['spill'],'state':state,
                'externalInflowM3PerYear':q,'fullNetEvaporationM3PerYear':net,
                'fullBalanceM3PerYear':full,'estimatedStageM':stage,'estimatedWetCells':wet_count,
                'unresolvedFlatBandCells':band_count,'unresolvedFlatBandFraction':band_share,
                'estimatedDryRunoffM3PerYear':dry_runoff,'estimatedNetEvaporationM3PerYear':actual_evap,
                'balanceResidualM3PerYear':residual,
                'outflowM3PerYear':released,'outletNode':dest})
            q=released
        if dest>=0:
            discharge[dest]+=q;indegree[dest]-=1
            if indegree[dest]==0:queue.append(dest)
    if len(queue)!=int(active.sum()):raise ValueError('collapsed basin routing contains a cycle')
    return {'water_mask':wet.copy(),'water_level':level.copy(),'spill_surface':filled.reshape(shape),
            'component':component.reshape(shape),'parent':parent.reshape(shape),
            'node_receiver':receiver,'node_discharge':discharge,'basins':reports,
            'closed_boundary':None if closed_root is None else {
                'state':'unresolved', 'rootCell':closed_root,
                'routedInflowM3PerYear':float(discharge[closed_root]),
                'reason':'no supplied water or boundary outlet; storage and evaporation are not solved'}}
