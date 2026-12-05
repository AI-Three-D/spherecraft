"""Check conservative window screening against independently verified lake points.

This checks surveyed points, including windows whose corners contain the point.
It does not prove complete lake footprints or certify the provisional graph.
"""
import argparse
import json
from pathlib import Path
from types import SimpleNamespace
import numpy as np
from parentInflow import PlanetInflow,sha


def cell_at(direction,n):
    x,y,z=direction;ax,ay,az=abs(x),abs(y),abs(z)
    if max(ax,ay,az)==0:raise ValueError('zero direction')
    if ax>=ay and ax>=az:
        face=0 if x>0 else 1;u=(-z/x if x>0 else z/-x);v=y/abs(x)
    elif ay>=az:
        face=2 if y>0 else 3;u=x/abs(y);v=(-z/y if y>0 else z/-y)
    else:
        face=4 if z>0 else 5;u=(x/z if z>0 else -x/-z);v=y/abs(z)
    i=min(n-1,max(0,int(np.floor((u+1)*n/2))));j=min(n-1,max(0,int(np.floor((v+1)*n/2))))
    return face*n*n+j*n+i


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('survey',type=Path);p.add_argument('planet',type=Path);p.add_argument('flow',type=Path)
    p.add_argument('uncertainty',type=Path);p.add_argument('output',type=Path)
    args=p.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    survey=json.loads(args.survey.read_text());record=json.loads((args.uncertainty/'report.json').read_text())
    if record['surveySHA256']!=sha(args.survey):raise ValueError('screen and survey differ')
    parent=PlanetInflow(args.planet,args.flow,uncertainty_folder=args.uncertainty)
    if parent.subcell_source_cells is None:raise ValueError('source mask is missing')
    grid=SimpleNamespace(base=np.zeros((5,5)),dx=16.)
    missing=[];checked=0;worst_candidates=0
    for lake in survey['results']:
        d=np.asarray(lake['representativeDirection'],dtype=float);d/=np.linalg.norm(d)
        lat=float(np.rad2deg(np.arcsin(d[1])));lon=float(np.rad2deg(np.arctan2(d[2],d[0])))
        expected=cell_at(d,parent.n)
        for origin in ([0.,0.],[31.,31.],[31.,-31.],[-31.,31.],[-31.,-31.]):
            meta={'radius':parent.radius,'lat':lat,'lon':lon,'originSouthEastM':origin,
                  'worldFingerprint':parent.meta['worldFingerprint']}
            possible=parent.possible_subcell_water(grid,meta);checked+=1;worst_candidates=max(worst_candidates,len(possible))
            if expected not in possible:missing.append({'lake':lake['index'],'cell':expected,'origin':origin})
    result={'scope':'known wet points in small centered and corner windows; conservative false positives and unsurveyed water remain',
        'surveySHA256':sha(args.survey),'uncertaintyReportSHA256':sha(args.uncertainty/'report.json'),
        'parentInflowSHA256':sha(Path(__file__).with_name('parentInflow.py')),'scriptSHA256':sha(Path(__file__)),
        'checkedWindows':checked,'missedKnownWater':len(missing),'maxCandidates':worst_candidates,'misses':missing}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
