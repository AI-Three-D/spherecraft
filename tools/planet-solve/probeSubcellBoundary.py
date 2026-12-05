"""Report surveyed subcell-water uncertainty at existing local boundaries.

This inspects a provisional, static parent graph. A boundary without detected
influence is not certified, and the result does not modify terrain or water.
"""
import argparse
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from parentInflow import PlanetInflow,sha
from auditDrySinks import dirs
from teacher_grid_game import GameGridConfig,load_game_grid


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('samples',type=Path);p.add_argument('parent',type=Path);p.add_argument('flow',type=Path)
    p.add_argument('uncertainty',type=Path);p.add_argument('output',type=Path)
    p.add_argument('--owner-site', help='site stem with an independently checked owner sidecar')
    p.add_argument('--owner-directory',type=Path)
    p.add_argument('--terminal-directory',type=Path,help='optional classified static parent paths')
    args=p.parse_args()
    if bool(args.owner_site)!=bool(args.owner_directory):p.error('--owner-site and --owner-directory must be supplied together')
    if args.output.exists():raise FileExistsError(args.output)
    parent=PlanetInflow(args.parent,args.flow,uncertainty_folder=args.uncertainty,terminal_folder=args.terminal_directory)
    sites={}
    for path in sorted(args.samples.glob('*.f32')):
        owner_dir=args.owner_directory if path.stem==args.owner_site else None
        grid,meta=load_game_grid(path,GameGridConfig(runoff_model='climate'),owner_directory=owner_dir)
        boundary=parent.boundaries(grid,meta)
        affected=[edge for edge in boundary.incoming if edge['sampledSubcellInfluence']=='detected']
        sites[path.stem]={'sampleSHA256':sha(path),'incomingEdges':len(boundary.incoming),
            'possibleInteriorSourceCells':len(parent.possible_subcell_water(grid,meta)),
            'affectedIncomingEdges':len(affected),'totalIncomingM3PerYear':sum(e['dischargeM3PerYear'] for e in boundary.incoming),
            'affectedIncomingM3PerYear':sum(e['dischargeM3PerYear'] for e in affected),
            'affectedLocalCells':int(np.count_nonzero(boundary.inflow_subcell_uncertain)),
            'outgoingEdges':len(boundary.outgoing),
            'affectedOutgoingEdges':sum(e['sampledSubcellInfluence']=='detected' for e in boundary.outgoing)}
        if parent.subcell_lakes is not None:
            sites[path.stem]['possibleInteriorLakes']=parent.describe_subcell_water(grid,meta)
        if parent.terminal_class is not None:
            sites[path.stem]['incomingTerminalClasses']={kind:sum(e['parentTerminal']==kind for e in boundary.incoming)
                for kind in ('dry-unresolved','lake-unbudgeted','ocean')}
            needs_rejection=any(e['parentTerminal']!='ocean' and e['dischargeM3PerYear']>0 for e in boundary.incoming)
            parent.reject_unresolved_terminal_inflow=True
            try:
                parent.boundaries(grid,meta)
            except ValueError as exc:
                if 'dry or unbudgeted lake terminal' not in str(exc) or not needs_rejection:raise
                sites[path.stem]['strictTerminalScreenRejected']=True
            else:
                if needs_rejection:raise ValueError('terminal screen accepted an unresolved parent inflow')
                sites[path.stem]['strictTerminalScreenRejected']=False
            finally:
                parent.reject_unresolved_terminal_inflow=False
        print(path.stem,json.dumps(sites[path.stem]),flush=True)
    # Positive control: center a small diagnostic window on the receiver of
    # a real affected edge. Its source is outside the window by construction.
    candidates=np.flatnonzero((parent.uncertainty!=0)&(parent.receiver>=0)&(parent.discharge>0))
    if not candidates.size:raise ValueError('no affected parent edge for positive control')
    source=int(candidates[0]);destination=int(parent.receiver[source]);a,b=dirs(np.array([source,destination]),parent.n)
    lat=float(np.arcsin(b[1]));lon=float(np.arctan2(b[2],b[0]));dot=float(a@b)
    if dot<=0:raise ValueError('invalid parent edge for positive control')
    east=np.array([-np.sin(lon),0.,np.cos(lon)])
    south=np.array([np.sin(lat)*np.cos(lon),-np.cos(lat),np.sin(lat)*np.sin(lon)])
    displacement=max(abs(parent.radius*(a@east)/dot),abs(parent.radius*(a@south)/dot))
    if not np.isfinite(displacement) or displacement<=0:raise ValueError('degenerate positive control edge')
    grid=SimpleNamespace(base=np.zeros((5,5)),dx=displacement/4,water=np.zeros((5,5),dtype=bool),level=np.full((5,5),np.nan))
    meta={'radius':parent.radius,'lat':float(np.rad2deg(lat)),'lon':float(np.rad2deg(lon)),
          'worldFingerprint':parent.meta['worldFingerprint']}
    control_boundary=parent.boundaries(grid,meta)
    matching=[e for e in control_boundary.incoming if e['sourceCell']==source and e['receiverCell']==destination]
    if len(matching)!=1 or matching[0]['sampledSubcellInfluence']!='detected':
        raise ValueError('affected edge was not flagged at the positive-control boundary')
    parent.reject_detected_subcell_inflow=True
    try:
        parent.boundaries(grid,meta)
    except ValueError as exc:
        if 'unresolved sampled subcell water' not in str(exc):raise
    else:
        raise ValueError('strict subcell control accepted a known affected inflow')
    finally:
        parent.reject_detected_subcell_inflow=False
    control={'sourceCell':source,'receiverCell':destination,'edge':matching[0],
             'affectedLocalCells':int(np.count_nonzero(control_boundary.inflow_subcell_uncertain)),
             'strictModeRejectedAffectedInflow':True}
    print('positive-control',json.dumps(control),flush=True)
    sources=[Path(__file__),Path(__file__).with_name('parentInflow.py')]
    result={'scope':'influence detected along the provisional graph only; no unaffected site is certified',
        'parentManifestSHA256':sha(args.parent/'manifest.json'),'flowSummarySHA256':sha(args.flow/'summary.json'),
        'uncertaintyReportSHA256':sha(args.uncertainty/'report.json'),
        'sourceSHA256':{str(x.name):sha(x) for x in sources},'sites':sites,'positiveControl':control}
    if args.owner_directory:
        result['ownerSidecarReportSHA256']=sha(args.owner_directory/'report.json')
    if args.terminal_directory:
        result['terminalReportSHA256']=sha(args.terminal_directory/'report.json')
    args.output.write_text(json.dumps(result,indent=2)+'\n')


if __name__=='__main__':main()
