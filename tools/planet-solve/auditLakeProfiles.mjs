// Independent resampling of fitted 2 m centrelines plus 2 m cross-sections
// at a configurable station interval. This checks existing ground and water only: it does not bake or
// certify an actual river field and cannot prove full lake water balance.
import {createHash} from 'node:crypto';
import {access,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cellDir} from '../../core/world/hydrology/waterGraph.js';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';

const [input,run,refinement,output,strideArg='16',mode]=process.argv.slice(2);
const stationStride=Number(strideArg);
if(!input||!run||!refinement||!output||!Number.isInteger(stationStride)||stationStride<1||stationStride>128||(mode&&mode!=='--resume'))
    throw new Error('Use INPUT CANDIDATES REFINEMENT OUTPUT [STATION_STRIDE] [--resume]');
const sha=b=>createHash('sha256').update(b).digest('hex');
const mBytes=await readFile(join(input,'manifest.json')),m=JSON.parse(mBytes);
const cBytes=await readFile(join(run,'connections.json')),s=JSON.parse(await readFile(join(run,'summary.json')));
const rBytes=await readFile(join(refinement,'report.json')),r=JSON.parse(rBytes);
if(s.inputManifestSHA256!==sha(mBytes)||s.filesSHA256['connections.json']!==sha(cBytes)||
   r.inputManifestSHA256!==sha(mBytes)||r.candidateSHA256!==sha(cBytes))throw new Error('Candidate or refinement provenance mismatch');
const cMap=new Map(JSON.parse(cBytes).connections.map(c=>[c.source,c]));
const candidates=r.results.filter(x=>x.status==='centreline-feasible').sort((a,b)=>a.source-b.source);
const paths=['tools/planet-solve/auditLakeProfiles.mjs','valley_lab/sample.js','core/world/hydrology/waterGraph.js',
    'core/world/terrain-generator/lakeTable.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(paths.map(async p=>[p,sha(await readFile(p))])));
let exists=true;try{await access(output);}catch{exists=false;}
if(exists&&!mode)throw new Error('Output exists; use --resume');if(!exists&&mode)throw new Error('Cannot resume missing output');
if(!exists)await mkdir(output,{recursive:false});
let report={scope:'independent 2 m centreline and sampled bank diagnostic; no actual river field or complete lake balance',
    worldFingerprint:m.worldFingerprint,inputManifestSHA256:sha(mBytes),candidateSHA256:sha(cBytes),refinementSHA256:sha(rBytes),
    sourceSHA256,settings:{alongSpacingM:2,crossSpacingM:2,stationSpacingM:2*stationStride,bankSearchM:40,bedDepthM:1,maxCutM:24,maxAboveM:2,maxSlope:.1},results:[]};
if(exists){report=JSON.parse(await readFile(join(output,'report.json'),'utf8'));
    if(report.settings.stationSpacingM!==2*stationStride||report.inputManifestSHA256!==sha(mBytes)||report.candidateSHA256!==sha(cBytes)||report.refinementSHA256!==sha(rBytes)||
       JSON.stringify(report.sourceSHA256)!==JSON.stringify(sourceSHA256))throw new Error('Cannot resume changed audit');}
const done=new Set(report.results.map(x=>x.source));
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    page.on('console',x=>{if(['error','warn'].includes(x.type()))console.error('[page]',x.text());});
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js');
        const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'}),device=await adapter.requestDevice();
        device.addEventListener('uncapturederror',e=>console.error(e.error.message));
        const sampler=await createValleySampler(device);
        window.sampleAuditChunk=async({centre,radius,directions})=>{
            const before=sampler.lakeSurveyStats();sampler.prepareArea(centre,radius);
            if((sampler.lakeSurveyStats().evictedRecent??0)!==(before.evictedRecent??0))throw new Error('Lake table evicted recent records');
            const data=await sampler.read(new Float32Array(directions));return {data:Array.from(data),keys:sampler.lakeRecordKeys()};
        };
        return {radius:sampler.radius,seaLevel:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radius!==m.radiusM||info.seaLevel!==m.seaLevelM||info.worldFingerprint!==m.worldFingerprint)throw new Error('Fine sampler world mismatch');
    for(const fitted of candidates){
        if(done.has(fitted.source))continue;
        const c=cMap.get(fitted.source),stageBytes=await readFile(join(refinement,fitted.stageFile));
        if(sha(stageBytes)!==fitted.stageSHA256)throw new Error('Corrupt fitted stages');
        const stages=new Float64Array(stageBytes.buffer.slice(stageBytes.byteOffset,stageBytes.byteOffset+stageBytes.byteLength));
        const nodes=c.path.map(id=>cellDir(id,m.faceSize)),centreDirs=[];
        for(let i=0;i<nodes.length-1;i++){
            const a=nodes[i],b=nodes[i+1],distance=m.radiusM*Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
            const steps=Math.max(1,Math.ceil(distance/report.settings.alongSpacingM));
            for(let j=0;j<steps;j++){
                const t=j/steps,v=a.map((x,k)=>x*(1-t)+b[k]*t),norm=Math.hypot(...v);
                centreDirs.push(v[0]/norm,v[1]/norm,v[2]/norm,0);
            }
        }
        centreDirs.push(...nodes.at(-1),0);
        if(centreDirs.length/4!==stages.length)throw new Error('Fitted stage count does not match reconstructed path');
        const stations=[],crossDirs=[];
        for(let i=0;i<stages.length;i+=stationStride){
            const p=centreDirs.slice(i*4,i*4+3),before=Math.max(0,i-1),after=Math.min(stages.length-1,i+1);
            const t=[0,1,2].map(k=>centreDirs[after*4+k]-centreDirs[before*4+k]);
            const radial=t.reduce((a,v,k)=>a+v*p[k],0);for(let k=0;k<3;k++)t[k]-=radial*p[k];
            const tn=Math.hypot(...t);if(!(tn>0))throw new Error('Degenerate river tangent');for(let k=0;k<3;k++)t[k]/=tn;
            const cross=[p[1]*t[2]-p[2]*t[1],p[2]*t[0]-p[0]*t[2],p[0]*t[1]-p[1]*t[0]],cn=Math.hypot(...cross);
            for(let k=0;k<3;k++)cross[k]/=cn;
            for(let off=-40;off<=40;off+=2){const angle=off/m.radiusM,cs=Math.cos(angle),sn=Math.sin(angle);
                crossDirs.push(p[0]*cs+cross[0]*sn,p[1]*cs+cross[1]*sn,p[2]*cs+cross[2]*sn,0);}
            stations.push(i);
        }
        const sampleSet=async dirs=>{
            const count=dirs.length/4,ground=new Float64Array(count),level=new Float64Array(count),kind=new Uint8Array(count),keysOut=new Array(count);
            for(let first=0;first<count;first+=2000){
                const last=Math.min(count,first+2000),middle=Math.floor((first+last-1)/2),centre=dirs.slice(middle*4,middle*4+3);
                let radius=0;for(let i=first;i<last;i++){
                    const k=i*4,dot=Math.min(1,Math.max(-1,dirs[k]*centre[0]+dirs[k+1]*centre[1]+dirs[k+2]*centre[2]));
                    radius=Math.max(radius,Math.acos(dot)*info.radius);
                }
                const chunk=await page.evaluate(x=>window.sampleAuditChunk(x),{centre,radius:radius+256,directions:dirs.slice(first*4,last*4)}),map=new Map(chunk.keys);
                for(let i=first;i<last;i++){
                    const k=(i-first)*13,raw=chunk.data[k],authored=chunk.data[k+1],lakeLevel=chunk.data[k+2],rel=chunk.data[k+3],slot=chunk.data[k+4];
                    const sea=authored<=info.seaLevel,wet=!sea&&slot>=0&&rel<1&&authored<lakeLevel;
                    if(sea||wet){kind[i]=sea?2:1;level[i]=sea?info.seaLevel:lakeLevel;ground[i]=authored;
                        if(wet){keysOut[i]=map.get(slot);if(keysOut[i]===undefined)throw new Error('Sampled lake has no stable key');}}
                    else {const t=Math.max(0,Math.min(1,(rel-1.02)/.22)),shore=slot>=0?1-t*t*(3-2*t):0;ground[i]=raw*(1-shore)+authored*shore;}
                }
            }
            return {ground,level,kind,keys:keysOut};
        };
        const line=await sampleSet(centreDirs),cross=await sampleSet(crossDirs);
        const row={source:c.source,sourceKey:c.sourceKey,target:c.target,partialBudgetM3PerYear:fitted.partialBudgetM3PerYear,
            centreSamples:stages.length,stageMismatchSamples:0,unexpectedWaterSamples:0,cutOverLimitSamples:0,
            aboveGroundSamples:0,uphillSamples:0,overSlopeSamples:0,bankStations:0,leftBankMissing:0,rightBankMissing:0,
            maxCutM:0,maxAboveM:0,maxExistingWaterMismatchM:0};
        for(let i=0;i<stages.length;i++){
            if(line.kind[i]){
                const expected=line.kind[i]===2?c.target===0:line.keys[i]===c.sourceKey||line.keys[i]===c.targetKey;
                if(!expected)row.unexpectedWaterSamples++;
                const d=Math.abs(line.level[i]-stages[i]);row.maxExistingWaterMismatchM=Math.max(row.maxExistingWaterMismatchM,d);
                if(d>.04)row.stageMismatchSamples++;
            }else{
                const cut=line.ground[i]-(stages[i]-1),above=stages[i]-line.ground[i];
                row.maxCutM=Math.max(row.maxCutM,cut);row.maxAboveM=Math.max(row.maxAboveM,above);
                if(cut>24+1e-6)row.cutOverLimitSamples++;if(above>2+1e-6)row.aboveGroundSamples++;
            }
            if(i){const a=(i-1)*4,b=i*4,d=m.radiusM*Math.hypot(centreDirs[a]-centreDirs[b],centreDirs[a+1]-centreDirs[b+1],centreDirs[a+2]-centreDirs[b+2]);
                if(stages[i]>stages[i-1]+1e-8)row.uphillSamples++;if((stages[i-1]-stages[i])/d>.1+1e-8)row.overSlopeSamples++;}
        }
        for(let j=0;j<stations.length;j++){
            const i=stations[j];if(line.kind[i])continue;row.bankStations++;
            let left=false,right=false;
            for(let k=0;k<20;k++)if(cross.kind[j*41+k]===0&&cross.ground[j*41+k]>=stages[i]-.04)left=true;
            for(let k=21;k<41;k++)if(cross.kind[j*41+k]===0&&cross.ground[j*41+k]>=stages[i]-.04)right=true;
            if(!left)row.leftBankMissing++;if(!right)row.rightBankMissing++;
        }
        report.results.push(row);await writeFile(join(output,'report.json.tmp'),JSON.stringify(report,null,2));await rename(join(output,'report.json.tmp'),join(output,'report.json'));
        console.log(`${report.results.length}/${candidates.length} ${c.sourceKey}: missing banks ${row.leftBankMissing+row.rightBankMissing}, water mismatches ${row.stageMismatchSamples}`);
    }
}finally{await browser.close();}
