"""Experimental same-grid parent-to-child drainage snapshot handoff.

No cross-resolution remapping, evolving parent history, or water geometry is
inferred here. A child uses the parent's graph and source for one time snapshot;
its fixed boundary is still not a production erosion boundary condition.
"""
from copy import deepcopy

import numpy as np

from flow_partition import partition
from stochastic_flow import StochasticFlow
from teacher_grid import TeacherGrid


def make_child(parent, receivers, bounds, *, allow_unbudgeted_lake_routes=False):
    # The parent graph must respect current dry slopes and caller-owned water.
    check = StochasticFlow(parent, 0., 0., flow_receivers=receivers,
                           allow_unbudgeted_lake_routes=allow_unbudgeted_lake_routes)
    check.route()
    source = parent.rain * parent.dx**2 + parent.inflow
    child_flow = partition(receivers, source, bounds)
    y0, y1, x0, x1 = bounds
    s = np.s_[y0:y1, x0:x1]
    kind = parent.water_kind[s]
    river = np.where(parent.river[s], child_flow.receivers, -1)
    lake = np.where(parent.lake[s], child_flow.receivers, -1)
    floor = np.where(np.isfinite(parent.floor[s]), parent.floor[s], np.nan)
    child = TeacherGrid(parent.base[s], parent.dx, water_kind=kind, water_level=parent.level[s],
                        river_receivers=river, lake_receivers=lake, dry_floor=floor,
                        inflow=child_flow.local_source + child_flow.parent_inflow,
                        erodibility=parent.erodibility[s], uplift=parent.uplift[s],
                        max_cut=parent.max_cut[s], max_fill=parent.max_fill[s],
                        lake_owner=parent.lake_owner[s],lake_owner_namespace=parent.lake_owner_namespace)
    meta = deepcopy(getattr(parent, 'meta', {}))
    origin = np.asarray(meta.get('originSouthEastM', [0., 0.]), dtype=float)
    parent_shape = np.asarray(parent.base.shape)
    centre_offset = (np.array([y0+y1-1, x0+x1-1]) - (parent_shape-1)) * parent.dx / 2.
    meta['originSouthEastM'] = (origin + centre_offset).tolist()
    child.meta = meta
    return child, child_flow
