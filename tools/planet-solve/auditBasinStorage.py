"""Check a bounded sampled-basin storage curve against direct volume sums.

This remains a geometric diagnostic: supplied thresholds and a dry surrounding
domain do not establish catchments, water history, or a lake outlet.
"""
import argparse
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'))
from basin_storage import BasinStorage
from lakeInundationControl import connectivity_threshold
from parentInflow import sha


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('survey',type=Path);parser.add_argument('output',type=Path);parser.add_argument('max_rise_m',type=float)
    parser.add_argument('--climate-report',type=Path,help='optional local climate proxy for an illustrative one-year step')
    args=parser.parse_args()
    if args.output.exists():raise FileExistsError(args.output)
    if not np.isfinite(args.max_rise_m) or args.max_rise_m<=0:raise ValueError('maximum rise must be finite and positive')
    m=json.loads((args.survey/'report.json').read_text());n=m['size']
    for name in ('sample.f32','owner.u32'):
        if sha(args.survey/name)!=m['filesSHA256'][name]:raise ValueError('survey checksum mismatch')
    data=np.fromfile(args.survey/'sample.f32',dtype='<f4').reshape(n,n,13)
    owner=np.fromfile(args.survey/'owner.u32',dtype='<u4').reshape(n,n)
    if not np.isfinite(data).all():raise ValueError('nonfinite terrain sample')
    ground=data[:,:,1].astype(float);target=owner==m['index'];other=((owner!=0)&~target)|(ground<=m['seaLevelM'])
    if int(target.sum())!=m['targetWetSamples']:raise ValueError('target lake sample is inconsistent')
    initial=float(m['levelM']);maximum=initial+args.max_rise_m
    threshold=connectivity_threshold(ground,target,other,initial)
    centre=np.asarray(m['centre']);a1=np.asarray(m['a1']);a2=np.asarray(m['a2']);pitch=m['spacingM'];radius=m['radiusM']
    yy,xx=np.indices((n,n));x=(xx-(n-1)/2)*pitch/radius;y=(yy-(n-1)/2)*pitch/radius
    vector=centre[None,None,:]+x[:,:,None]*a1[None,None,:]+y[:,:,None]*a2[None,None,:]
    area=pitch**2*abs(np.linalg.det(np.stack([centre,a1,a2])))/np.linalg.norm(vector,axis=2)**3
    basin=BasinStorage(ground,area,threshold,target,initial,maximum,blocked_water=other)
    connected=(threshold<=maximum)&(ground<maximum)
    if not np.array_equal(basin.sampled_water_mask(float(basin.volumes[0])),target):
        raise RuntimeError('initial sampled water mask differs')
    if not np.array_equal(basin.sampled_water_mask(float(basin.volumes[-1])),connected):
        raise RuntimeError('maximum sampled water mask differs')
    direct=float(((maximum-ground[connected])*area[connected]).sum())
    if not np.isclose(basin.volumes[-1],direct,rtol=1e-10,atol=1e-6):raise RuntimeError('basin storage does not match direct volume sum')
    jumps=np.array([high-low for low,high in basin.filling_intervals])
    oracle=Path(__file__).resolve().parents[1]/'valley-lab'/'oracle'
    result={'scope':'bounded dry-domain storage geometry only; no verified flood history, catchment, climate or outlet',
        'surveyReportSHA256':sha(args.survey/'report.json'),
        'sourceSHA256':{Path(__file__).name:sha(Path(__file__)),'basin_storage.py':sha(oracle/'basin_storage.py'),
                        'lakeInundationControl.py':sha(Path(__file__).with_name('lakeInundationControl.py'))},
        'lakeIndex':m['index'],'initialStageM':initial,'maximumStageM':maximum,
        'initialSampledVolumeM3':float(basin.volumes[0]),'maximumSampledVolumeM3':float(basin.volumes[-1]),
        'secondaryBasinFillEvents':len(jumps),'largestSecondaryFillM3':float(jumps.max(initial=0)),
        'surveyBoundaryReached':False}
    if len(jumps):
        low,high=basin.filling_intervals[int(np.argmax(jumps))]
        middle=low+(high-low)/2;bounds=basin.secondary_area_bounds(middle)
        result['largestFillHalfway']={'volumeM3':middle,'stageM':basin.state(middle).stage_m,
            'minimumWetAreaM2':bounds.minimum_m2,'maximumWetAreaM2':bounds.maximum_m2}
    if args.climate_report:
        climate=json.loads(args.climate_report.read_text())
        if climate['surveyReportSHA256']!=sha(args.survey/'report.json') or climate['lakeIndex']!=m['index']:
            raise ValueError('climate control belongs to another survey')
        wet_area=float(area[target].sum())
        forcing={'inflow_m3_per_year':climate['routes']['sampled-target']['landRunoffM3PerYear'],
            'precipitation_m_per_year':climate['sampledLakePrecipitationM3PerYear']/wet_area,
            'evaporation_m_per_year':climate['sampledLakeEvaporationM3PerYear']/wet_area}
        step=basin.advance_climate(float(basin.volumes[0]),1.,**forcing)
        result['climateControl']={'scope':'illustrative local D8 inflow and uniform sampled climate; not a verified lake forecast',
            'climateReportSHA256':sha(args.climate_report),'requestedYears':1.,'elapsedYears':step.elapsed_years,
            'status':step.status,'stageM':step.state.stage_m,'volumeM3':step.state.volume_m3,
            'inflowM3':step.inflow_m3,'precipitationM3':step.precipitation_m3,'evaporationM3':step.evaporation_m3}
        time_bounds=basin.time_to_volume_bounds(float(basin.volumes[0]),float(basin.volumes[-1]),**forcing)
        result['climateControl']['timeToSurveyLimitBounds']={'earliestYears':time_bounds.earliest_years,
            'latestYears':time_bounds.latest_years,'scope':'monotonic filling with no outlet under the illustrative constant forcing'}
        if step.status=='secondary-basin':
            time=basin.secondary_fill_time_bounds(step.state.volume_m3,**forcing)
            result['climateControl']['secondaryFillTimeBounds']={'earliestYears':time.earliest_years,'latestYears':time.latest_years,
                'minimumNetM3PerYear':time.minimum_net_rate_m3_per_year,'maximumNetM3PerYear':time.maximum_net_rate_m3_per_year}
        assumed=basin.advance_climate(float(basin.volumes[0]),1.,**forcing,allow_uniform_single_column=True)
        result['climateControl']['uniformSingleColumnControl']={'scope':'optional uniform-column approximation; subcell geometry is not established',
            'elapsedYears':assumed.elapsed_years,'status':assumed.status,'stageM':assumed.state.stage_m,
            'volumeM3':assumed.state.volume_m3,'inPartialBasin':assumed.state.partial_secondary_basin}
        volume=float(basin.volumes[0]);elapsed=0.;last=None
        for _ in range(12):
            last=basin.advance_climate(volume,1/12,**forcing);elapsed+=last.elapsed_years;volume=last.state.volume_m3
            if last.status!='complete':break
        result['climateControl']['monthlyControl']={'elapsedYears':elapsed,'status':last.status,
            'finalStageM':last.state.stage_m,'finalVolumeM3':volume,
            'differenceFromOneStepM3':abs(volume-step.state.volume_m3)
                if step.status==last.status and abs(elapsed-step.elapsed_years)<1e-10 else None}
    args.output.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))


if __name__=='__main__':main()
