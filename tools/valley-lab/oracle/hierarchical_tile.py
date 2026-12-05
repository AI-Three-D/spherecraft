"""Experimental canonical tiles with a shared static planet inflow.

The source and planet snapshot must already be in the same world and local
projection. This does not solve evolving parent boundaries, cube-face/LOD
transitions, overlapping river corridors, or unprovided lake outlets.
"""
from copy import deepcopy
from dataclasses import dataclass

import numpy as np

from fixed_reach import FixedReach
from fine_water_guard import guarded_tile
from sediment_flux import SedimentConfig
from stochastic_flow import StochasticFlow
from teacher_grid import LAKE, RIVER, TeacherGrid


@dataclass(frozen=True)
class HierarchicalTileConfig:
    years: int = 100_000
    step_years: int = 500
    incision: float = 1.45e-6
    diffusivity: float = .005
    sediment: SedimentConfig | None = None
    require_subcell_screening: bool = False
    require_ocean_terminal_inflow: bool = False


class HierarchicalTileSolver:
    def __init__(self, source, layout, planet, config=HierarchicalTileConfig(), on_complete=None):
        self.source = deepcopy(source)
        self.layout, self.planet, self.config, self.on_complete = layout, planet, config, on_complete
        self.tile_sediment = {}
        source = self.source
        self.metadata = deepcopy(getattr(source, 'meta', {}))
        if any(k not in self.metadata for k in ('lat','lon','radius','worldFingerprint')):
            raise ValueError('source requires spherical projection and world fingerprint')
        if source.base.shape[0] != source.base.shape[1] or source.base.shape[0] % 2 != 1:
            raise ValueError('source must be an odd-sized square grid')
        if np.any(source.inflow):
            raise ValueError('source inflow must be supplied only by the shared planet')
        if (not isinstance(config.years, int) or not isinstance(config.step_years, int) or
                config.years <= 0 or config.step_years <= 0 or config.years % config.step_years):
            raise ValueError('years must be a positive whole number of steps')
        if not isinstance(config.require_subcell_screening,bool):raise ValueError('subcell screening setting must be boolean')
        if not isinstance(config.require_ocean_terminal_inflow,bool):raise ValueError('terminal screening setting must be boolean')
        if config.require_subcell_screening and (getattr(planet,'uncertainty',None) is None or
            getattr(planet,'subcell_source_cells',None) is None or not callable(getattr(planet,'possible_subcell_water',None))):
            raise ValueError('subcell screening requires surveyed parent uncertainty and source masks')
        if config.require_ocean_terminal_inflow and getattr(planet,'terminal_class',None) is None:
            raise ValueError('terminal screening requires a classified parent graph')
        if (layout.samples_per_side-1)*source.dx > 32800:
            raise ValueError('canonical padded tile exceeds 32.8 km')
        origin = np.asarray(self.metadata.get('originSouthEastM', [0.,0.]), dtype=float)/source.dx
        if origin.shape != (2,) or not np.isfinite(origin).all() or not np.allclose(origin, np.rint(origin), atol=1e-9):
            raise ValueError('source origin must lie on its projection lattice')
        self.source_start = np.rint(origin).astype(int) - (source.base.shape[0]-1)//2

    def __call__(self, tile_y, tile_x):
        source, layout = self.source, self.layout
        side = layout.samples_per_side
        world_start = np.array([tile_y,tile_x])*layout.tile_cells - layout.halo_cells
        local = world_start-self.source_start
        if np.any(local < 0) or np.any(local+side > source.base.shape):
            raise ValueError('shared input does not cover the canonical tile and its halo')
        y,x = map(int,local)
        section = np.s_[y:y+side,x:x+side]
        kinds = source.water_kind[section]
        river = np.full((side,side), -1, dtype=np.int64)
        lake = np.full((side,side), -1, dtype=np.int64)
        width = source.base.shape[1]
        for row,col in np.argwhere((kinds == RIVER) | (kinds == LAKE)):
            dest = int(source.river_receivers[y+row,x+col] if kinds[row,col] == RIVER
                       else source.lake_receivers[y+row,x+col])
            if dest < 0: continue
            ry,rx = divmod(dest,width)
            if y <= ry < y+side and x <= rx < x+side:
                (river if kinds[row,col] == RIVER else lake)[row,col] = (ry-y)*side + rx-x
            elif 0 < row < side-1 and 0 < col < side-1:
                raise ValueError('water receiver exits a canonical tile away from its rim')
        floor = np.where(np.isfinite(source.floor[section]), source.floor[section], np.nan)
        child = TeacherGrid(source.base[section], source.dx, water_kind=kinds, water_level=source.level[section],
                            river_receivers=river, lake_receivers=lake, dry_floor=floor,
                            runoff=source.rain[section], erodibility=source.erodibility[section], uplift=source.uplift[section],
                            max_cut=source.max_cut[section], max_fill=source.max_fill[section],
                            lake_owner=source.lake_owner[section],lake_owner_namespace=source.lake_owner_namespace)
        centre = (world_start+(side-1)/2.)*source.dx
        child.meta = {**self.metadata, 'size':side, 'spacing':source.dx, 'originSouthEastM':centre.tolist()}
        if self.config.require_subcell_screening and len(self.planet.possible_subcell_water(child,child.meta)):
            details=''
            if getattr(self.planet,'subcell_lakes',None) is not None and callable(getattr(self.planet,'describe_subcell_water',None)):
                records=self.planet.describe_subcell_water(child,child.meta)
                details=': '+', '.join(f"{r['index']} ({r['status']}; outlet {r['outletStatus']})" for r in records)
            raise ValueError('unresolved sampled subcell water may intersect the canonical tile'+details)
        inflow, edges = self.planet.window(child, child.meta)
        if inflow.shape != child.base.shape or not np.isfinite(inflow).all() or np.any(inflow < 0):
            raise ValueError('parent returned invalid boundary discharge')
        if self.config.require_subcell_screening and any(e.get('sampledSubcellInfluence')!='not-detected' for e in edges):
            raise ValueError('parent inflow is affected by or unassessed for sampled subcell water')
        if self.config.require_ocean_terminal_inflow:
            for edge in edges:
                discharge=edge.get('dischargeM3PerYear')
                if not isinstance(discharge,(int,float)) or not np.isfinite(discharge) or discharge<0:
                    raise ValueError('parent inflow has no valid edge discharge')
                if discharge>0 and edge.get('parentTerminal')!='ocean':
                    raise ValueError('parent inflow follows a dry or unbudgeted lake terminal')
        child.inflow[:] = inflow
        process = StochasticFlow(child, self.config.incision, self.config.diffusivity, sediment=self.config.sediment)
        for _ in range(self.config.years//self.config.step_years): process.advance(self.config.step_years)
        result = child.finish(process.height)
        if self.config.sediment is not None:
            self.tile_sediment[(int(tile_y),int(tile_x))] = {
                'erodedM3':process.sediment_eroded_m3, 'depositedM3':process.sediment_deposited_m3,
                'exportedM3':process.sediment_exported_m3, 'heldM3':float(process.sediment_held.sum())}
        if self.on_complete: self.on_complete((int(tile_y),int(tile_x)), edges)
        return result.height

    def field(self):
        return FixedReach(self.layout, self)

    def guard_fine_tile(self, before, after, wet, dry_floor, spacing, bounds, *, max_correction_grade=.5, strict=True):
        """Guard supplied fine samples using this source's finite change bound.

        The caller supplies matching fine terrain, authoritative water and a
        complete halo; matching a source bound does not certify the parent,
        projections, unseen samples, river routing or sediment budget.
        """
        bound=self.source.max_change_m
        if bound is None:raise ValueError('fine water guarding requires finite teacher cut and fill limits')
        return guarded_tile(before,after,wet,dry_floor,spacing,bounds,max_delta_m=bound,
                            max_correction_grade=max_correction_grade,strict=strict)
