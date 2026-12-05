"""Clip a static planet drainage graph to one local spherical window.

This experimental handoff injects discharge, not visible water or river
geometry. It is approximate across resolutions: a parent cell can straddle a
child boundary. Exit stages are sampled from the parent for diagnostics; the
handoff does not yet impose them or provide changing history, lake outlets or
LOD rules.
"""
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from auditDrySinks import dirs
from terminalClasses import terminal_classes


def sha(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def validate_world(parent_id, child_id, allow_unverified=False):
    for fingerprint in (parent_id, child_id):
        if fingerprint and (not isinstance(fingerprint, str) or len(fingerprint) != 64 or
                            any(char not in '0123456789abcdef' for char in fingerprint)):
            raise ValueError('invalid world fingerprint')
    if parent_id and child_id and parent_id != child_id:
        raise ValueError('parent and local windows have different world fingerprints')
    if (not parent_id or not child_id) and not allow_unverified:
        raise ValueError('parent and local windows require a world fingerprint')


def entries(a, b, half_south, half_east):
    """Return entry parameters for segments that enter an open rectangle."""
    if a.shape != b.shape or a.ndim != 2 or a.shape[1] != 2:
        raise ValueError('segments must be matching N by 2 arrays')
    lower = np.array([-half_south, -half_east])
    upper = -lower
    if not np.isfinite([half_south, half_east]).all() or min(half_south, half_east) <= 0:
        raise ValueError('rectangle must have positive finite half widths')
    delta = b-a
    lo, hi = np.zeros(len(a)), np.ones(len(a))
    valid = np.isfinite(a).all(axis=1) & np.isfinite(b).all(axis=1)
    for axis in range(2):
        zero = delta[:,axis] == 0
        valid &= ~(zero & ((a[:,axis] < lower[axis]) | (a[:,axis] > upper[axis])))
        with np.errstate(divide='ignore', invalid='ignore'):
            t0 = (lower[axis]-a[:,axis])/delta[:,axis]
            t1 = (upper[axis]-a[:,axis])/delta[:,axis]
        lo = np.maximum(lo, np.where(zero, -np.inf, np.minimum(t0,t1)))
        hi = np.minimum(hi, np.where(zero, np.inf, np.maximum(t0,t1)))
    # An origin on the boundary is assigned to the outside side when the
    # segment moves inward. Tangential and point contacts carry no inflow.
    initially_inside = np.all((a > lower) & (a < upper), axis=1)
    valid &= ~initially_inside & (hi > np.maximum(lo, 0.)) & (lo <= 1.) & (hi > 0.)
    t = np.maximum(lo, 0.)
    middle = a + delta*((t+np.minimum(hi,1.))/2.)[:,None]
    valid &= np.all((middle > lower) & (middle < upper), axis=1)
    return valid, t


def rim_indices(position, rows, cols, spacing):
    position=np.asarray(position,dtype=float)
    if (position.ndim != 2 or position.shape[1] != 2 or min(rows,cols)<3 or
            not np.isfinite(position).all() or not np.isfinite(spacing) or spacing<=0):
        raise ValueError('invalid boundary sample positions')
    y=np.clip(np.rint(position[:,0]/spacing+(rows-1)/2).astype(int),0,rows-1)
    x=np.clip(np.rint(position[:,1]/spacing+(cols-1)/2).astype(int),0,cols-1)
    side=np.argmin(np.column_stack((y,rows-1-y,x,cols-1-x)),axis=1)
    y[side==0]=0;y[side==1]=rows-1;x[side==2]=0;x[side==3]=cols-1
    return y,x


@dataclass(frozen=True)
class ParentBoundary:
    inflow: np.ndarray
    incoming: list
    outlet_mask: np.ndarray
    outgoing: list
    # None means unassessed. False means this specific survey found no
    # influence along the supplied graph; it is not a certification.
    inflow_subcell_uncertain: np.ndarray | None = None


class PlanetInflow:
    def __init__(self, input_folder, flow_folder, *, allow_unverified_world=False, uncertainty_folder=None,
                 reject_detected_subcell_inflow=False, terminal_folder=None, reject_unresolved_terminal_inflow=False):
        if not isinstance(reject_detected_subcell_inflow,bool):raise ValueError('subcell rejection must be boolean')
        if not isinstance(reject_unresolved_terminal_inflow,bool):raise ValueError('terminal rejection must be boolean')
        if reject_detected_subcell_inflow and uncertainty_folder is None:
            raise ValueError('subcell rejection requires an uncertainty survey')
        if reject_unresolved_terminal_inflow and terminal_folder is None:
            raise ValueError('terminal rejection requires a terminal classification')
        self.input = Path(input_folder)
        self.flow = Path(flow_folder)
        self.meta = json.loads((self.input/'manifest.json').read_text())
        self.summary = json.loads((self.flow/'summary.json').read_text())
        self.allow_unverified_world = allow_unverified_world
        self.reject_detected_subcell_inflow = reject_detected_subcell_inflow
        self.reject_unresolved_terminal_inflow = reject_unresolved_terminal_inflow
        if self.summary['inputManifestSHA256'] != sha(self.input/'manifest.json'):
            raise ValueError('parent graph belongs to a different planet input')
        if 'height.f64' in self.summary['filesSHA256']:
            raise ValueError('parent terrain changes must be supplied to the child before its drainage')
        for name, expected in self.summary['filesSHA256'].items():
            if sha(self.flow/name) != expected: raise ValueError(f'corrupt parent field {name}')
        for name in ('height.f32','kind.u8','stage.f32'):
            if sha(self.input/name) != self.meta['filesSHA256'][name]:raise ValueError(f'corrupt planet input {name}')
        self.n, self.radius = self.meta['faceSize'], self.meta['radiusM']
        if not isinstance(self.n,int) or isinstance(self.n,bool) or self.n<2 or not np.isfinite(self.radius) or self.radius<=0:
            raise ValueError('invalid parent sphere dimensions')
        shape = 6*self.n*self.n
        self.receiver = np.memmap(self.flow/'receiver.i32', dtype='<i4', mode='r', shape=(shape,))
        self.discharge = np.memmap(self.flow/'discharge.f64', dtype='<f8', mode='r', shape=(shape,))
        self.height = np.memmap(self.input/'height.f32', dtype='<f4', mode='r', shape=(shape,))
        self.kind = np.memmap(self.input/'kind.u8', dtype='u1', mode='r', shape=(shape,))
        self.stage = np.memmap(self.input/'stage.f32', dtype='<f4', mode='r', shape=(shape,))
        self.terminal_class=None
        if terminal_folder is not None:
            directory=Path(terminal_folder);report=json.loads((directory/'report.json').read_text());path=directory/'terminal-class.u8'
            if (report['parentManifestSHA256']!=sha(self.input/'manifest.json') or
                report['flowSummarySHA256']!=sha(self.flow/'summary.json') or
                report['worldFingerprint']!=self.meta.get('worldFingerprint') or
                report['filesSHA256']['terminal-class.u8']!=sha(path) or path.stat().st_size!=shape):
                raise ValueError('terminal classification does not match the parent flow')
            classification=np.memmap(path,dtype='u1',mode='r',shape=(shape,))
            if not np.array_equal(classification,terminal_classes(self.receiver,self.kind)):
                raise ValueError('terminal classification disagrees with the parent graph')
            self.terminal_class=classification
        self.uncertainty = None
        self.subcell_source_cells = None
        self.subcell_lakes = None
        self.lake_owner_namespace = None
        if uncertainty_folder is not None:
            directory=Path(uncertainty_folder);report=json.loads((directory/'report.json').read_text())
            path=directory/'uncertain.u8'
            if (report['inputManifestSHA256']!=sha(self.input/'manifest.json') or
                report['flowSummarySHA256']!=sha(self.flow/'summary.json') or
                report['worldFingerprint']!=self.meta.get('worldFingerprint') or
                report['filesSHA256']['uncertain.u8']!=sha(path) or path.stat().st_size!=shape):
                raise ValueError('subcell uncertainty does not match the parent flow')
            self.uncertainty=np.memmap(path,dtype='u1',mode='r',shape=(shape,))
            if np.any(self.uncertainty>1):raise ValueError('invalid subcell uncertainty values')
            if 'source-cells.u8' in report['filesSHA256']:
                source_path=directory/'source-cells.u8'
                if sha(source_path)!=report['filesSHA256']['source-cells.u8'] or source_path.stat().st_size!=shape:
                    raise ValueError('subcell source mask does not match the parent flow')
                sources=np.memmap(source_path,dtype='u1',mode='r',shape=(shape,))
                if np.any(sources>1) or int(np.count_nonzero(sources))!=report['sourceCells']:
                    raise ValueError('invalid subcell source mask')
                self.subcell_source_cells=np.flatnonzero(sources)
            if 'source-lakes.json' in report['filesSHA256']:
                lake_path=directory/'source-lakes.json'
                if sha(lake_path)!=report['filesSHA256']['source-lakes.json'] or self.subcell_source_cells is None:
                    raise ValueError('subcell lake registry does not match the parent flow')
                registry=json.loads(lake_path.read_text());namespace=registry['waterManifestSHA256']
                if namespace!=report.get('waterManifestSHA256') or not isinstance(namespace,str) or len(namespace)!=64 or any(c not in '0123456789abcdef' for c in namespace):
                    raise ValueError('invalid subcell lake namespace')
                lakes={};indexed=set()
                for lake in registry['lakes']:
                    ident=lake['index']
                    if not isinstance(ident,int) or isinstance(ident,bool) or ident<=0 or ident in lakes or not np.isfinite(lake['levelM']):
                        raise ValueError('invalid subcell lake record')
                    cells=[]
                    for entry in lake['coarseCells']:
                        cell=entry['cell']
                        if not isinstance(cell,int) or isinstance(cell,bool) or not 0<=cell<shape or entry['samples']<=0:
                            raise ValueError('invalid subcell lake cell')
                        cells.append(cell);indexed.add(cell)
                    if not cells:raise ValueError('subcell lake has no sampled cell')
                    lakes[ident]={'index':ident,'key':lake['key'],'levelM':lake['levelM'],'cells':tuple(cells)}
                if indexed!=set(self.subcell_source_cells.tolist()):raise ValueError('subcell lake registry and source mask differ')
                self.subcell_lakes=lakes;self.lake_owner_namespace=namespace

    def possible_subcell_water(self, grid, meta):
        """Conservative candidate parent cells near a local window.

        These are not exact water intersections. Each cube cell is projected
        by its four corners and bounded conservatively in the local plane;
        callers must refine candidates before treating them as actual water.
        """
        if self.subcell_source_cells is None:raise ValueError('subcell source survey is unavailable')
        if meta['radius']!=self.radius:raise ValueError('parent and local windows have different planet radii')
        validate_world(self.meta.get('worldFingerprint'),meta.get('worldFingerprint'),self.allow_unverified_world)
        lat,lon=np.deg2rad([meta['lat'],meta['lon']])
        origin=np.asarray(meta.get('originSouthEastM',[0.,0.]),dtype=float)
        rows,cols=grid.base.shape
        if (origin.shape!=(2,) or not np.isfinite(origin).all() or not np.isfinite([lat,lon,grid.dx]).all() or
            grid.dx<=0 or min(rows,cols)<3):raise ValueError('invalid local window')
        hs,he=(rows-1)*grid.dx/2,(cols-1)*grid.dx/2
        if 2*max(hs,he)>32800:raise ValueError('local window exceeds 32.8 km')
        ids=self.subcell_source_cells
        if not len(ids):return np.empty(0,dtype=np.int64)
        c=np.array([np.cos(lat)*np.cos(lon),np.sin(lat),np.cos(lat)*np.sin(lon)])
        east=np.array([-np.sin(lon),0.,np.cos(lon)])
        south=np.array([np.sin(lat)*np.cos(lon),-np.cos(lat),np.sin(lat)*np.sin(lon)])
        face,rem=np.divmod(ids,self.n*self.n);row,col=np.divmod(rem,self.n)
        corners=np.empty((len(ids),4,3),dtype=float)
        for k,(dy,dx) in enumerate(((0,0),(0,1),(1,0),(1,1))):
            x=2*(col+dx)/self.n-1;y=2*(row+dy)/self.n-1
            for f in range(6):
                take=face==f
                if f==0:corners[take,k]=np.column_stack((np.ones(take.sum()),y[take],-x[take]))
                if f==1:corners[take,k]=np.column_stack((-np.ones(take.sum()),y[take],x[take]))
                if f==2:corners[take,k]=np.column_stack((x[take],np.ones(take.sum()),-y[take]))
                if f==3:corners[take,k]=np.column_stack((x[take],-np.ones(take.sum()),y[take]))
                if f==4:corners[take,k]=np.column_stack((x[take],y[take],np.ones(take.sum())))
                if f==5:corners[take,k]=np.column_stack((-x[take],y[take],-np.ones(take.sum())))
        denominator=corners@c
        visible=(denominator>0).all(axis=1)
        horizon=(denominator>0).any(axis=1)&~visible
        safe=np.where(visible[:,None],denominator,1.)
        east_m=self.radius*(corners@east)/safe-origin[1]
        south_m=self.radius*(corners@south)/safe-origin[0]
        # Float32 direction sampling can move a boundary by a few ulps.
        margin=2*self.radius*np.finfo(np.float32).eps+1e-6
        intersects=(visible&(east_m.min(axis=1)<=he+margin)&(east_m.max(axis=1)>=-he-margin)&
                    (south_m.min(axis=1)<=hs+margin)&(south_m.max(axis=1)>=-hs-margin))
        return ids[intersects|horizon].copy()

    def describe_subcell_water(self,grid,meta):
        """Describe sampled lake identities in candidate cells; outlets stay unknown."""
        if self.subcell_lakes is None:raise ValueError('subcell lake registry is unavailable')
        cells=set(self.possible_subcell_water(grid,meta).tolist());records=[]
        namespace_ok=getattr(grid,'lake_owner_namespace',None)==self.lake_owner_namespace
        owners=getattr(grid,'lake_owner',None)
        for lake in self.subcell_lakes.values():
            possible=sorted(cells.intersection(lake['cells']))
            if not possible:continue
            sample_count=0;stage_error=None
            if namespace_ok and owners is not None:
                owned=(owners==lake['index'])&grid.lake;sample_count=int(np.count_nonzero(owned))
                if sample_count:stage_error=float(np.max(np.abs(grid.level[owned]-lake['levelM'])))
            if not namespace_ok or owners is None:status='owner-unavailable'
            elif not sample_count:status='not-sampled'
            elif stage_error>.04:status='stage-mismatch'
            else:status='represented-at-samples'
            records.append({'index':lake['index'],'key':lake['key'],'possibleCells':possible,'sampleCount':sample_count,
                            'stageErrorM':stage_error,'status':status,'outletStatus':'unverified'})
        return records

    def window(self, grid, meta):
        boundary=self.boundaries(grid,meta)
        return boundary.inflow,boundary.incoming

    def boundaries(self, grid, meta):
        if meta['radius'] != self.radius:
            raise ValueError('parent and local windows have different planet radii')
        validate_world(self.meta.get('worldFingerprint'), meta.get('worldFingerprint'), self.allow_unverified_world)
        lat, lon = np.deg2rad([meta['lat'],meta['lon']])
        c = np.array([np.cos(lat)*np.cos(lon), np.sin(lat), np.cos(lat)*np.sin(lon)])
        east = np.array([-np.sin(lon),0.,np.cos(lon)])
        south = np.array([np.sin(lat)*np.cos(lon),-np.cos(lat),np.sin(lat)*np.sin(lon)])
        origin = np.asarray(meta.get('originSouthEastM', [0.,0.]), dtype=float)
        if origin.shape != (2,) or not np.isfinite(origin).all(): raise ValueError('invalid local origin')
        rows, cols = grid.base.shape
        hs, he = (rows-1)*grid.dx/2, (cols-1)*grid.dx/2
        if 2*max(hs,he)>32800:raise ValueError('local window exceeds 32.8 km')
        ids = np.flatnonzero(self.receiver >= 0)
        d = dirs(ids, self.n)
        dot = d @ c
        # Parent edges are local D8 arcs. A generous metric margin covers
        # their full length before projecting only nearby candidates.
        margin = 6*self.radius/self.n
        near = (dot > 0) & (dot >= np.cos((np.hypot(hs,he)+np.linalg.norm(origin)+margin)/self.radius))
        ids, d, dot = ids[near], d[near], dot[near]
        to_ids = self.receiver[ids].astype(np.int64)
        e = dirs(to_ids, self.n)
        dot_end = e @ c
        valid = dot_end > 0
        ids,to_ids,d,dot,e,dot_end = ids[valid],to_ids[valid],d[valid],dot[valid],e[valid],dot_end[valid]
        a = np.column_stack((self.radius*(d@south)/dot-origin[0], self.radius*(d@east)/dot-origin[1]))
        b = np.column_stack((self.radius*(e@south)/dot_end-origin[0], self.radius*(e@east)/dot_end-origin[1]))
        hit, t = entries(a,b,hs,he)
        inbound_ids, inbound_to = ids[hit],to_ids[hit]
        position = a[hit]+(b[hit]-a[hit])*t[hit,None]
        iy = np.clip(np.rint(position[:,0]/grid.dx+(rows-1)/2).astype(int), 1, rows-2)
        ix = np.clip(np.rint(position[:,1]/grid.dx+(cols-1)/2).astype(int), 1, cols-2)
        inflow = np.zeros((rows,cols), dtype=float)
        q = np.asarray(self.discharge[inbound_ids])
        np.add.at(inflow,(iy,ix),q)
        uncertain_map=None
        if self.uncertainty is not None:
            uncertain_map=np.zeros((rows,cols),dtype=bool)
            np.logical_or.at(uncertain_map,(iy,ix),self.uncertainty[inbound_ids].astype(bool))
            if self.reject_detected_subcell_inflow and uncertain_map.any():
                raise ValueError('parent inflow is affected by unresolved sampled subcell water')
        if (getattr(self,'reject_unresolved_terminal_inflow',False) and
            (getattr(self,'terminal_class',None) is None or np.any((self.terminal_class[inbound_ids]!=2)&(q>0)))):
            raise ValueError('parent inflow follows a dry or unbudgeted lake terminal')
        def subcell_status(cell):
            if self.uncertainty is None:return 'unassessed'
            return 'detected' if self.uncertainty[cell] else 'not-detected'
        def terminal_status(cell):
            classes=getattr(self,'terminal_class',None)
            return 'unassessed' if classes is None else ('dry-unresolved','lake-unbudgeted','ocean')[classes[cell]]
        edges = [{'sourceCell': int(s), 'receiverCell': int(to), 'southM': float(pos[0]), 'eastM': float(pos[1]),
                  'localRow': int(y), 'localColumn': int(x), 'dischargeM3PerYear': float(v),
                  'sampledSubcellInfluence':subcell_status(s),'parentTerminal':terminal_status(s)}
                 for s,to,pos,y,x,v in zip(inbound_ids,inbound_to,position,iy,ix,q)]
        leaving, reverse_t = entries(b,a,hs,he)
        src,dst=ids[leaving],to_ids[leaving]
        fraction=1.-reverse_t[leaving]
        exit_position=a[leaving]+(b[leaving]-a[leaving])*fraction[:,None]
        ey,ex=rim_indices(exit_position,rows,cols,grid.dx)
        outlet_mask=np.zeros((rows,cols),dtype=bool);outlet_mask[ey,ex]=True
        z0=np.where(self.kind[src]!=0,self.stage[src],self.height[src])
        z1=np.where(self.kind[dst]!=0,self.stage[dst],self.height[dst])
        levels=z0+(z1-z0)*fraction
        outgoing=[{'sourceCell':int(s),'receiverCell':int(to),'southM':float(pos[0]),'eastM':float(pos[1]),
                   'localRow':int(y),'localColumn':int(x),'parentSurfaceM':float(z),
                   'localSurfaceM':float(grid.level[y,x] if grid.water[y,x] else grid.base[y,x]),
                   'dischargeM3PerYear':float(v),'sampledSubcellInfluence':subcell_status(s),'parentTerminal':terminal_status(s)}
                  for s,to,pos,y,x,z,v in zip(src,dst,exit_position,ey,ex,levels,self.discharge[src])]
        return ParentBoundary(inflow,edges,outlet_mask,outgoing,uncertain_map)
