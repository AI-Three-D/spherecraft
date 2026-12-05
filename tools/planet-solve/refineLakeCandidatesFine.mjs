// Fit candidate stages to 2 m centreline terrain and exact supplied lake/sea
// levels. Results remain diagnostic: no lateral bank, bed-field, discharge or
// lake ownership is published. Unexpected intervening water rejects the path.
import {createHash} from 'node:crypto';
import {access,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cellDir} from '../../core/world/hydrology/waterGraph.js';
import {fitConstrainedProfile} from './planetLakeGraph.js';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';

const [input,run,budgetFile,output,mode]=process.argv.slice(2);
if(!input||!run||!budgetFile||!output||(mode&&mode!=='--resume'))throw new Error('Use INPUT CANDIDATE_RUN PARTIAL_BUDGET OUTPUT [--resume]');
const sha=b=>createHash('sha256').update(b).digest('hex');
const mBytes=await readFile(join(input,'manifest.json')),m=JSON.parse(mBytes);
const summary=JSON.parse(await readFile(join(run,'summary.json'))),candidateBytes=await readFile(join(run,'connections.json'));
const budgetBytes=await readFile(budgetFile),budget=JSON.parse(budgetBytes);
if(summary.inputManifestSHA256!==sha(mBytes)||budget.inputManifestSHA256!==sha(mBytes)||
   summary.filesSHA256['connections.json']!==sha(candidateBytes))throw new Error('Candidate or budget provenance mismatch');
const candidates=JSON.parse(candidateBytes).connections.filter(c=>c.status==='candidate').sort((a,b)=>a.source-b.source);
const budgets=new Map(budget.records.map(x=>[x.index,x.balanceM3PerYear]));
const sources=['tools/planet-solve/refineLakeCandidatesFine.mjs','tools/planet-solve/planetLakeGraph.js',
    'valley_lab/sample.js','core/world/hydrology/waterGraph.js','core/world/terrain-generator/lakeTable.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(sources.map(async p=>[p,sha(await readFile(p))])));
let exists=true;try{await access(output);}catch{exists=false;}
if(exists&&!mode)throw new Error('Output exists; use --resume');
if(!exists&&mode)throw new Error('Cannot resume missing output');
if(!exists)await mkdir(output,{recursive:false});
let report={scope:'2 m constrained centreline proposals only; no lateral bank, full water balance or river field',
    worldFingerprint:m.worldFingerprint,inputManifestSHA256:sha(mBytes),candidateSHA256:sha(candidateBytes),budgetSHA256:sha(budgetBytes),
    sourceSHA256,settings:{spacingM:2,bedDepthM:1,maxCutM:24,maxWaterAboveGroundM:2,maxSlope:.1,minSlope:0},results:[]};
if(exists){
    report=JSON.parse(await readFile(join(output,'report.json'),'utf8'));
    if(report.inputManifestSHA256!==sha(mBytes)||report.candidateSHA256!==sha(candidateBytes)||report.budgetSHA256!==sha(budgetBytes)||
       JSON.stringify(report.sourceSHA256)!==JSON.stringify(sourceSHA256))throw new Error('Cannot resume with changed inputs or sources');
    for(const x of report.results)if(x.stageFile&&sha(await readFile(join(output,x.stageFile)))!==x.stageSHA256)throw new Error('Corrupt fitted stage file');
}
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
        window.sampleFineProfile=async({centre,radius,directions})=>{
            const before=sampler.lakeSurveyStats();sampler.prepareArea(centre,radius);
            if((sampler.lakeSurveyStats().evictedRecent??0)!==(before.evictedRecent??0))throw new Error('Lake table evicted recent survey records');
            const data=await sampler.read(new Float32Array(directions));
            return {data:Array.from(data),keys:sampler.lakeRecordKeys()};
        };
        return {radius:sampler.radius,seaLevel:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radius!==m.radiusM||info.seaLevel!==m.seaLevelM||info.worldFingerprint!==m.worldFingerprint)throw new Error('Fine sampler belongs to another world');
    for(const c of candidates){
        if(done.has(c.source))continue;
        const nodes=c.path.map(id=>cellDir(id,m.faceSize)),dirs=[];
        for(let i=0;i<nodes.length-1;i++){
            const a=nodes[i],b=nodes[i+1],distance=m.radiusM*Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
            const steps=Math.max(1,Math.ceil(distance/report.settings.spacingM));
            for(let j=0;j<steps;j++){
                const t=j/steps,v=a.map((x,k)=>x*(1-t)+b[k]*t),norm=Math.hypot(...v);
                dirs.push(v[0]/norm,v[1]/norm,v[2]/norm,0);
            }
        }
        dirs.push(...nodes.at(-1),0);
        const count=dirs.length/4,ground=new Float64Array(count),lower=new Float64Array(count),upper=new Float64Array(count),
            preferred=new Float64Array(count),distances=new Float64Array(count-1);
        let unexpected=0,sourceWet=0,targetWet=0;
        for(let first=0;first<count;first+=2000){
            const last=Math.min(count,first+2000),middle=Math.floor((first+last-1)/2),centre=dirs.slice(middle*4,middle*4+3);
            let radius=0;for(let i=first;i<last;i++){
                const k=i*4,dot=Math.min(1,Math.max(-1,dirs[k]*centre[0]+dirs[k+1]*centre[1]+dirs[k+2]*centre[2]));
                radius=Math.max(radius,Math.acos(dot)*info.radius);
            }
            const chunk=await page.evaluate(x=>window.sampleFineProfile(x),{centre,radius:radius+256,directions:dirs.slice(first*4,last*4)});
            const keys=new Map(chunk.keys);
            for(let i=first;i<last;i++){
                const k=(i-first)*13,raw=chunk.data[k],authored=chunk.data[k+1],level=chunk.data[k+2],rel=chunk.data[k+3],slot=chunk.data[k+4];
                const sea=authored<=info.seaLevel,wet=!sea&&slot>=0&&rel<1&&authored<level;
                if(sea||wet){
                    const key=sea?null:keys.get(slot);if(!sea&&key===undefined)throw new Error('Sampled lake has no stable key');
                    const isSource=!sea&&key===c.sourceKey,isTarget=sea?c.target===0:key===c.targetKey;
                    if(!isSource&&!isTarget)unexpected++;
                    if(isSource)sourceWet++;if(isTarget)targetWet++;
                    const z=sea?info.seaLevel:level;ground[i]=z;lower[i]=upper[i]=preferred[i]=z;
                }else{
                    const t=Math.max(0,Math.min(1,(rel-1.02)/.22)),shore=slot>=0?1-t*t*(3-2*t):0;
                    const h=raw*(1-shore)+authored*shore;ground[i]=h;
                    lower[i]=h+report.settings.bedDepthM-report.settings.maxCutM;
                    upper[i]=h+report.settings.maxWaterAboveGroundM;preferred[i]=h+.2;
                }
            }
        }
        for(let i=0;i<count-1;i++){
            const a=i*4,b=(i+1)*4;distances[i]=m.radiusM*Math.hypot(dirs[a]-dirs[b],dirs[a+1]-dirs[b+1],dirs[a+2]-dirs[b+2]);
        }
        const sourceLevel=c.stages[0],targetLevel=c.stages.at(-1);
        let stages=null,reason=null;
        if(unexpected)reason='unexpected-existing-water';
        else if(!sourceWet||!targetWet)reason='missing-sampled-endpoint';
        else{
            stages=fitConstrainedProfile(lower,upper,distances,sourceLevel,targetLevel,preferred,
                {maxSlope:report.settings.maxSlope,minSlope:report.settings.minSlope});
            if(!stages)reason='fine-profile-constraints';
        }
        const entry={source:c.source,sourceKey:c.sourceKey,target:c.target,targetKey:c.targetKey,samples:count,
            sourceWetSamples:sourceWet,targetWetSamples:targetWet,unexpectedWaterSamples:unexpected,
            partialBudgetM3PerYear:budgets.get(c.source)??null,status:reason??'centreline-feasible'};
        if(stages){
            const bytes=Buffer.from(Float64Array.from(stages).buffer),name=`stage-${c.source}.f64`;
            await writeFile(join(output,name),bytes);entry.stageFile=name;entry.stageSHA256=sha(bytes);
        }
        report.results.push(entry);
        await writeFile(join(output,'report.json.tmp'),JSON.stringify(report,null,2));
        await rename(join(output,'report.json.tmp'),join(output,'report.json'));
        console.log(`${report.results.length}/${candidates.length} ${c.sourceKey}: ${entry.status}`);
    }
}finally{await browser.close();}
