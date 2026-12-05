"""Audit the global candidate-basin water budget and graph conservation."""
import argparse
import hashlib
import json
from pathlib import Path
import numpy as np


def sha(path):
    with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('input',type=Path);p.add_argument('run',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    m=json.loads((args.input/'manifest.json').read_text());s=json.loads((args.run/'summary.json').read_text())
    if s['inputManifestSHA256']!=sha(args.input/'manifest.json'):raise ValueError('planet input mismatch')
    for folder,manifest in ((args.input,m),(args.run,s)):
        for name,expected in manifest['filesSHA256'].items():
            if sha(folder/name)!=expected:raise ValueError(f'corrupt file {name}')
    n,R=m['faceSize'],m['radiusM'];shape=(6,n,n)
    water=np.fromfile(args.input/'kind.u8',dtype='u1').reshape(shape)
    runoff=np.fromfile(args.input/'runoff.f32',dtype='<f4').reshape(shape)
    component=np.fromfile(args.run/'component.i32',dtype='<i4').reshape(shape)
    parent=np.fromfile(args.run/'parent.i32',dtype='<i4').reshape(shape)
    q=np.fromfile(args.run/'discharge.f64',dtype='<f8').reshape(shape)
    axis=2*(np.arange(n)+.5)/n-1
    area=(1+axis[:,None]**2+axis[None,:]**2)**-1.5
    area*=4*np.pi*R*R/(6*area.sum())
    nonbasin=(water==0)&(component<0)
    land_runoff=float(np.sum(np.where(nonbasin,runoff*area,0.),dtype=np.float64))
    wet_sink=float(q[water!=0].sum(dtype=np.float64))
    dry_root=float(q[(water==0)&(component<0)&(parent<0)].sum(dtype=np.float64))
    basins=json.loads((args.run/'basins.json').read_text())
    dry_in_basin=sum(b['estimatedDryRunoffM3PerYear'] for b in basins)
    net_evap=sum(b['estimatedNetEvaporationM3PerYear'] for b in basins)
    residual=land_runoff+dry_in_basin-net_evap-wet_sink-dry_root
    throughput=abs(land_runoff)+abs(dry_in_basin)+abs(net_evap)+abs(wet_sink)+abs(dry_root)
    if abs(residual)>1e-9*max(1.,throughput):raise ValueError(f'global water accounting failed: {residual}')
    if not np.isfinite(q).all() or np.any(q<0):raise ValueError('invalid discharge')
    report={'scope':'arithmetic conservation of candidate states only; not proof of natural water or outlet geometry',
        'nonbasinLandRunoffM3PerYear':land_runoff,'candidateBasinDryRunoffM3PerYear':dry_in_basin,
        'candidateBasinNetEvaporationM3PerYear':net_evap,'flowIntoExistingWetCellsM3PerYear':wet_sink,
        'dryRootFlowM3PerYear':dry_root,'globalResidualM3PerYear':residual,
        'relativeResidual':abs(residual)/max(1.,throughput),'basinCount':len(basins),
        'runSummarySHA256':sha(args.run/'summary.json'),'auditorSHA256':sha(Path(__file__))}
    args.output.write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report,indent=2))


if __name__=='__main__':main()
