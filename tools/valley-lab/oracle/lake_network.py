"""Conservative diagnostic for explicitly connected lake storage nodes.

Connections and rating curves must already be supplied and verified by the
caller. This model does not find catchments, outlets, beds or rivers. Each
rating must be valid across the receiver stages during the step; a check on
initial and final stages rejects backwater or uphill connections. The climate
exchange and incoming upstream outflow are held constant during each step,
so timestep convergence still has to be checked by the caller.
"""
from dataclasses import dataclass

import numpy as np

from lake_storage import LakeStorage


@dataclass(frozen=True)
class LakeNode:
    storage: LakeStorage
    volume_m3: float
    inflow_m3_per_year: float = 0.
    precipitation_m_per_year: float = 0.
    evaporation_m_per_year: float = 0.
    # None means a closed lake. A positive integer names another node; zero
    # denotes an explicit external receiver with a supplied fixed stage.
    receiver: int | None = None
    external_stage_m: float | None = None


@dataclass(frozen=True)
class LakeNetworkStep:
    lakes: dict
    external_outflow_m3: float
    residual_m3: float


def advance_lakes(nodes, years):
    if not isinstance(nodes,dict) or not nodes or not np.isfinite(years) or years<=0:
        raise ValueError('lake network needs nodes and a positive finite timestep')
    for ident,node in nodes.items():
        if not isinstance(ident,int) or isinstance(ident,bool) or ident<=0 or not isinstance(node,LakeNode) or not isinstance(node.storage,LakeStorage):
            raise ValueError('invalid lake node')
        receiver=node.receiver
        if receiver is not None and (not isinstance(receiver,int) or isinstance(receiver,bool) or receiver<0 or receiver==ident or (receiver!=0 and receiver not in nodes)):
            raise ValueError('invalid lake receiver')
        if (receiver is None)!=(node.storage.outlet_stage is None):
            raise ValueError('lake outlet and receiver must both be explicit')
        if receiver==0:
            if node.external_stage_m is None or not np.isfinite(node.external_stage_m):
                raise ValueError('external receiver needs a finite stage')
        elif node.external_stage_m is not None:
            raise ValueError('external stage applies only to external receivers')
    indegree={ident:0 for ident in nodes}
    for node in nodes.values():
        if node.receiver not in (None,0):indegree[node.receiver]+=1
    queue=sorted(ident for ident,count in indegree.items() if count==0);order=[]
    while queue:
        ident=queue.pop();order.append(ident);receiver=nodes[ident].receiver
        if receiver not in (None,0):
            indegree[receiver]-=1
            if indegree[receiver]==0:queue.append(receiver)
    if len(order)!=len(nodes):raise ValueError('lake connections contain a cycle')
    upstream={ident:0. for ident in nodes};results={};external=0.
    for ident in order:
        node=nodes[ident]
        step=node.storage.step(node.volume_m3,years,
            inflow_m3_per_year=node.inflow_m3_per_year+upstream[ident]/years,
            precipitation_m_per_year=node.precipitation_m_per_year,
            evaporation_m_per_year=node.evaporation_m_per_year)
        results[ident]=step
        if node.receiver==0:external+=step.outflow_m3
        elif node.receiver is not None:upstream[node.receiver]+=step.outflow_m3
    # Reject the entire step if an active rating would run into a higher
    # stage. This does not model tailwater-sensitive flow or dynamic routing.
    for ident,node in nodes.items():
        result=results[ident]
        if not result.outflow_m3:continue
        source_min=min(node.storage.stage_at_volume(node.volume_m3),result.stage_m)
        if node.receiver==0:target_max=node.external_stage_m
        else:
            target=nodes[node.receiver]
            target_max=max(target.storage.stage_at_volume(target.volume_m3),results[node.receiver].stage_m)
        if source_min<=target_max:raise ValueError('outlet requires a verified downhill, non-backwater receiver')
    initial=sum(node.volume_m3 for node in nodes.values())
    incoming=years*sum(node.inflow_m3_per_year for node in nodes.values())
    rain=sum(step.precipitation_m3 for step in results.values())
    evap=sum(step.evaporation_m3 for step in results.values())
    final=sum(step.volume_m3 for step in results.values())
    residual=initial+incoming+rain-evap-external-final
    if not np.isfinite([initial,incoming,rain,evap,external,final,residual]).all():raise ValueError('lake network budget overflow')
    if not np.isclose(residual,0.,rtol=0.,atol=1e-10*max(1.,initial+incoming+rain)):
        raise RuntimeError('lake network water budget did not balance')
    return LakeNetworkStep(results,float(external),float(residual))
