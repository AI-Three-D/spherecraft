// Fit 2 m centreline stages under existing bank elevations sampled at a
// configurable station interval.
// This creates no terrain or water. Between-station banks, the actual 2 m bed,
// climate completeness and lake outlets still require independent checks.
import {createHash} from 'node:crypto';
import {access,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cellDir} from '../../core/world/hydrology/waterGraph.js';
import {fitConstrainedProfile} from './planetLakeGraph.js';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';

const [input,run,refinement,output,strideArg='16',mode]=process.argv.slice(2);
const stationStride=Number(strideArg);
if(!input||!run||!refinement||!output||!Number.isInteger(stationStride)||stationStride<1||stationStride>128||(mode&&mode!=='--resume'))
    throw new Error('Use INPUT CANDIDATES REFINEMENT OUTPUT [STATION_STRIDE] [--resume]');
const sha=b=>createHash('sha256').update(b).digest('hex');
const mb=await readFile(join(input,'manifest.json')),m=JSON.parse(mb),cb=await readFile(join(run,'connections.json')),
    summary=JSON.parse(await readFile(join(run,'summary.json'))),rb=await readFile(join(refinement,'report.json')),r=JSON.parse(rb);
if(summary.inputManifestSHA256!==sha(mb)||summary.filesSHA256['connections.json']!==sha(cb)||
   r.inputManifestSHA256!==sha(mb)||r.candidateSHA256!==sha(cb))throw new Error('Input provenance mismatch');
const candidateMap=new Map(JSON.parse(cb).connections.map(c=>[c.source,c]));
const candidates=r.results.filter(x=>x.status==='centreline-feasible').sort((a,b)=>a.source-b.source);
const paths=['tools/planet-solve/fitLakeBankProfiles.mjs','tools/planet-solve/planetLakeGraph.js','valley_lab/sample.js',
    'core/world/hydrology/waterGraph.js','core/world/terrain-generator/lakeTable.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(paths.map(async p=>[p,sha(await readFile(p))])));
let exists=true;try{await access(output);}catch{exists=false;}
if(exists&&!mode)throw new Error('Output exists; use --resume');if(!exists&&mode)throw new Error('Cannot resume missing output');
if(!exists)await mkdir(output,{recursive:false});
let report={scope:`2 m centreline and ${2*stationStride} m bank-station fit; no river field or complete water budget`,
    worldFingerprint:m.worldFingerprint,inputManifestSHA256:sha(mb),candidateSHA256:sha(cb),
    previousRefinementSHA256:sha(rb),sourceSHA256,settings:{alongSpacingM:2,crossSpacingM:2,stationSpacingM:2*stationStride,
        bankSearchM:40,bankFreeboardM:.05,bedDepthM:1,maxCutM:24,maxAboveM:2,maxSlope:.1,minSlope:0},results:[]};
if(exists){report=JSON.parse(await readFile(join(output,'report.json'),'utf8'));
    if(report.settings.stationSpacingM!==2*stationStride||report.inputManifestSHA256!==sha(mb)||report.candidateSHA256!==sha(cb)||report.previousRefinementSHA256!==sha(rb)||
       JSON.stringify(report.sourceSHA256)!==JSON.stringify(sourceSHA256))throw new Error('Cannot resume changed fit');
    for(const x of report.results)if(x.stageFile&&sha(await readFile(join(output,x.stageFile)))!==x.stageSHA256)throw new Error('Corrupt fitted stage');}
const done=new Set(report.results.map(x=>x.source));
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    page.on('console',x=>{if(['error','warn'].includes(x.type()))console.error('[page]',x.text());});
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js');
        const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'}),device=await adapter.requestDevice();
        device.addEventListener('uncapturederror',e=>console.error(e.error.message));const sampler=await createValleySampler(device);
        window.sampleBankFit=async({centre,radius,directions})=>{
            const before=sampler.lakeSurveyStats();sampler.prepareArea(centre,radius);
            if((sampler.lakeSurveyStats().evictedRecent??0)!==(before.evictedRecent??0))throw new Error('Lake table evicted recent records');
            const data=await sampler.read(new Float32Array(directions));return {data:Array.from(data),keys:sampler.lakeRecordKeys()};
        };
        return {radius:sampler.radius,seaLevel:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radius!==m.radiusM||info.seaLevel!==m.seaLevelM||info.worldFingerprint!==m.worldFingerprint)throw new Error('Fine sampler world mismatch');
    for(const prior of candidates){
        if(done.has(prior.source))continue;
        const c=candidateMap.get(prior.source),nodes=c.path.map(id=>cellDir(id,m.faceSize)),dirs=[];
        for(let i=0;i<nodes.length-1;i++){
            const a=nodes[i],b=nodes[i+1],length=m.radiusM*Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]),steps=Math.max(1,Math.ceil(length/2));
            for(let j=0;j<steps;j++){const t=j/steps,v=a.map((x,k)=>x*(1-t)+b[k]*t),l=Math.hypot(...v);dirs.push(v[0]/l,v[1]/l,v[2]/l,0);}
        }
        dirs.push(...nodes.at(-1),0);
        const count=dirs.length/4,stations=[],crossDirs=[];
        for(let i=0;i<count;i+=stationStride){
            const p=dirs.slice(i*4,i*4+3),before=Math.max(0,i-1),after=Math.min(count-1,i+1);
            const t=[0,1,2].map(k=>dirs[after*4+k]-dirs[before*4+k]),dot=t.reduce((a,v,k)=>a+v*p[k],0);
            for(let k=0;k<3;k++)t[k]-=dot*p[k];const len=Math.hypot(...t);if(!(len>0))throw new Error('Degenerate tangent');
            for(let k=0;k<3;k++)t[k]/=len;
            const normal=[p[1]*t[2]-p[2]*t[1],p[2]*t[0]-p[0]*t[2],p[0]*t[1]-p[1]*t[0]],nl=Math.hypot(...normal);
            for(let k=0;k<3;k++)normal[k]/=nl;
            for(let off=-40;off<=40;off+=2){const a=off/m.radiusM,cs=Math.cos(a),sn=Math.sin(a);
                crossDirs.push(p[0]*cs+normal[0]*sn,p[1]*cs+normal[1]*sn,p[2]*cs+normal[2]*sn,0);}
            stations.push(i);
        }
        const sampleSet=async points=>{
            const len=points.length/4,ground=new Float64Array(len),level=new Float64Array(len),kind=new Uint8Array(len),owner=new Array(len);
            for(let first=0;first<len;first+=2000){
                const last=Math.min(len,first+2000),mid=Math.floor((first+last-1)/2),centre=points.slice(mid*4,mid*4+3);let radius=0;
                for(let i=first;i<last;i++){const k=i*4,dot=Math.min(1,Math.max(-1,points[k]*centre[0]+points[k+1]*centre[1]+points[k+2]*centre[2]));radius=Math.max(radius,Math.acos(dot)*info.radius);}
                const chunk=await page.evaluate(x=>window.sampleBankFit(x),{centre,radius:radius+256,directions:points.slice(first*4,last*4)}),keys=new Map(chunk.keys);
                for(let i=first;i<last;i++){
                    const k=(i-first)*13,raw=chunk.data[k],authored=chunk.data[k+1],lakeLevel=chunk.data[k+2],rel=chunk.data[k+3],slot=chunk.data[k+4];
                    const sea=authored<=info.seaLevel,wet=!sea&&slot>=0&&rel<1&&authored<lakeLevel;
                    if(sea||wet){kind[i]=sea?2:1;level[i]=sea?info.seaLevel:lakeLevel;ground[i]=authored;
                        if(wet){owner[i]=keys.get(slot);if(owner[i]===undefined)throw new Error('Lake has no stable key');}}
                    else{const t=Math.max(0,Math.min(1,(rel-1.02)/.22)),shore=slot>=0?1-t*t*(3-2*t):0;ground[i]=raw*(1-shore)+authored*shore;}
                }
            }
            return {ground,level,kind,owner};
        };
        const line=await sampleSet(dirs),cross=await sampleSet(crossDirs);
        const lower=new Float64Array(count),upper=new Float64Array(count),preferred=new Float64Array(count),distances=new Float64Array(count-1);
        let unexpected=0,missingBankStations=0,sourceWet=0,targetWet=0;
        for(let i=0;i<count;i++){
            if(line.kind[i]){
                const isSource=line.kind[i]===1&&line.owner[i]===c.sourceKey;
                const isTarget=line.kind[i]===2?c.target===0:line.owner[i]===c.targetKey;
                if(!isSource&&!isTarget)unexpected++;if(isSource)sourceWet++;if(isTarget)targetWet++;
                lower[i]=upper[i]=preferred[i]=line.level[i];
            }else{
                lower[i]=line.ground[i]+1-24;upper[i]=line.ground[i]+2;preferred[i]=line.ground[i]+.2;
            }
            if(i){const a=(i-1)*4,b=i*4;distances[i-1]=m.radiusM*Math.hypot(dirs[a]-dirs[b],dirs[a+1]-dirs[b+1],dirs[a+2]-dirs[b+2]);}
        }
        for(let j=0;j<stations.length;j++){
            const i=stations[j];if(line.kind[i])continue;let left=-Infinity,right=-Infinity;
            for(let k=0;k<20;k++)if(cross.kind[j*41+k]===0)left=Math.max(left,cross.ground[j*41+k]);
            for(let k=21;k<41;k++)if(cross.kind[j*41+k]===0)right=Math.max(right,cross.ground[j*41+k]);
            if(!Number.isFinite(left)||!Number.isFinite(right)){missingBankStations++;continue;}
            // Keep an explicit margin rather than relying on equality at the
            // audit's 4 cm tolerance across independent GPU samples.
            upper[i]=Math.min(upper[i],left-report.settings.bankFreeboardM,right-report.settings.bankFreeboardM);
        }
        let stages=null,reason=null;
        if(unexpected)reason='unexpected-existing-water';else if(!sourceWet||!targetWet)reason='missing-sampled-endpoint';
        else if(missingBankStations)reason='bank-extent-unresolved';
        else {stages=fitConstrainedProfile(lower,upper,distances,c.stages[0],c.stages.at(-1),preferred,{maxSlope:.1,minSlope:0});
            if(!stages)reason='bank-or-profile-constraints';}
        const entry={source:c.source,sourceKey:c.sourceKey,target:c.target,targetKey:c.targetKey,samples:count,
            sourceWetSamples:sourceWet,targetWetSamples:targetWet,unexpectedWaterSamples:unexpected,unresolvedBankStations:missingBankStations,
            partialBudgetM3PerYear:prior.partialBudgetM3PerYear,status:reason??'centreline-feasible',bankFitted:!reason};
        if(stages){const b=Buffer.from(Float64Array.from(stages).buffer),name=`stage-${c.source}.f64`;
            await writeFile(join(output,name),b);entry.stageFile=name;entry.stageSHA256=sha(b);}
        report.results.push(entry);await writeFile(join(output,'report.json.tmp'),JSON.stringify(report,null,2));await rename(join(output,'report.json.tmp'),join(output,'report.json'));
        console.log(`${report.results.length}/${candidates.length} ${c.sourceKey}: ${entry.status}`);
    }
}finally{await browser.close();}
