// Probe every coarse lake-connection candidate against game terrain at 2 m
// along its centreline. This measures required cuts and water-stage conflicts;
// it does not carve a bed, check lateral banks, or publish a river field.
import {createHash} from 'node:crypto';
import {access,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cellDir} from '../../core/world/hydrology/waterGraph.js';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';

const [input,run,output,mode]=process.argv.slice(2);
if(!input||!run||!output||(mode&&mode!=='--resume'))throw new Error('Use INPUT CANDIDATE_RUN OUTPUT [--resume]');
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifestBytes=await readFile(join(input,'manifest.json')),manifest=JSON.parse(manifestBytes);
const summaryBytes=await readFile(join(run,'summary.json')),summary=JSON.parse(summaryBytes);
const candidateBytes=await readFile(join(run,'connections.json'));
if(summary.inputManifestSHA256!==sha(manifestBytes)||summary.filesSHA256['connections.json']!==sha(candidateBytes))throw new Error('Candidate provenance mismatch');
const candidates=JSON.parse(candidateBytes).connections.filter(c=>c.status==='candidate').sort((a,b)=>a.source-b.source);
const paths=['tools/planet-solve/auditLakeCandidatesFine.mjs','valley_lab/sample.js','core/world/hydrology/waterGraph.js',
    'core/world/terrain-generator/lakeTable.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(paths.map(async p=>[p,sha(await readFile(p))])));
let exists=true;try{await access(output);}catch{exists=false;}
if(exists&&!mode)throw new Error('Output exists; use --resume');
if(!exists&&mode)throw new Error('Cannot resume missing output');
if(!exists)await mkdir(output,{recursive:false});
let report={scope:'2 m centreline terrain diagnostic only; no lateral banks, water budget, or river field publication',
    worldFingerprint:manifest.worldFingerprint,candidateSHA256:sha(candidateBytes),inputManifestSHA256:sha(manifestBytes),
    sourceSHA256,spacingM:2,bedDepthM:1,maxCutM:24,maxWaterAboveGroundM:2,results:[]};
if(exists){
    report=JSON.parse(await readFile(join(output,'report.json'),'utf8'));
    if(report.candidateSHA256!==sha(candidateBytes)||report.inputManifestSHA256!==sha(manifestBytes)||
       JSON.stringify(report.sourceSHA256)!==JSON.stringify(sourceSHA256))throw new Error('Cannot resume with changed inputs or sources');
}
const done=new Set(report.results.map(x=>x.source));
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    page.on('console',m=>{if(['error','warn'].includes(m.type()))console.error('[page]',m.text());});
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js');
        const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        const device=await adapter.requestDevice();device.addEventListener('uncapturederror',e=>console.error(e.error.message));
        const sampler=await createValleySampler(device);
        window.auditFineChunk=async({centre,radius,directions})=>{
            const before=sampler.lakeSurveyStats();sampler.prepareArea(centre,radius);
            const after=sampler.lakeSurveyStats();
            if((after.evictedRecent??0)!==(before.evictedRecent??0))throw new Error('Lake table evicted recent survey records');
            const data=await sampler.read(new Float32Array(directions));
            const keys=sampler.lakeRecordKeys();
            return {data:Array.from(data),keys};
        };
        return {radius:sampler.radius,seaLevel:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radius!==manifest.radiusM||info.seaLevel!==manifest.seaLevelM||info.worldFingerprint!==manifest.worldFingerprint)
        throw new Error('Fine sampler does not match the parent world');
    for(const c of candidates){
        if(done.has(c.source))continue;
        const nodes=c.path.map(id=>cellDir(id,manifest.faceSize));
        const dirs=[],stages=[];
        for(let i=0;i<nodes.length-1;i++){
            const a=nodes[i],b=nodes[i+1],distance=manifest.radiusM*Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
            const steps=Math.max(1,Math.ceil(distance/report.spacingM));
            for(let j=0;j<steps;j++){
                const t=j/steps,v=a.map((x,k)=>x*(1-t)+b[k]*t),norm=Math.hypot(...v);
                dirs.push(v[0]/norm,v[1]/norm,v[2]/norm,0);
                stages.push(c.stages[i]*(1-t)+c.stages[i+1]*t);
            }
        }
        dirs.push(...nodes.at(-1),0);stages.push(c.stages.at(-1));
        const record={source:c.source,sourceKey:c.sourceKey,target:c.target,targetKey:c.targetKey,lengthM:c.lengthM,
            samples:stages.length,drySamples:0,cutOverLimitSamples:0,waterAboveGroundSamples:0,
            suppliedWaterSamples:0,suppliedWaterStageMismatchSamples:0,unexpectedWaterSamples:0,
            maximumRequiredCutM:0,maximumWaterAboveGroundM:0,maximumSuppliedStageMismatchM:0};
        for(let first=0;first<stages.length;first+=2000){
            const last=Math.min(stages.length,first+2000),middle=Math.floor((first+last-1)/2);
            const centre=dirs.slice(middle*4,middle*4+3);
            let radius=0;
            for(let i=first;i<last;i++){
                const j=i*4,dot=Math.min(1,Math.max(-1,dirs[j]*centre[0]+dirs[j+1]*centre[1]+dirs[j+2]*centre[2]));
                radius=Math.max(radius,Math.acos(dot)*info.radius);
            }
            const chunk=await page.evaluate(x=>window.auditFineChunk(x),{centre,radius:radius+256,directions:dirs.slice(first*4,last*4)});
            const keys=new Map(chunk.keys);
            for(let i=first;i<last;i++){
                const k=(i-first)*13,s=stages[i],raw=chunk.data[k],authored=chunk.data[k+1],lakeLevel=chunk.data[k+2],
                    rel=chunk.data[k+3],slot=chunk.data[k+4];
                const sea=authored<=info.seaLevel,wet=!sea&&slot>=0&&rel<1&&authored<lakeLevel;
                if(sea||wet){
                    record.suppliedWaterSamples++;
                    const level=sea?info.seaLevel:lakeLevel,key=sea?null:keys.get(slot);
                    if(!sea&&key===undefined)throw new Error('Fine sampled lake has no stable record key');
                    if((sea&&c.target!==0)||(!sea&&key!==c.sourceKey&&key!==c.targetKey))record.unexpectedWaterSamples++;
                    const mismatch=Math.abs(level-s);
                    record.maximumSuppliedStageMismatchM=Math.max(record.maximumSuppliedStageMismatchM,mismatch);
                    if(mismatch>.04)record.suppliedWaterStageMismatchSamples++;
                }else{
                    record.drySamples++;
                    const t=Math.max(0,Math.min(1,(rel-1.02)/.22)),shore=slot>=0?1-t*t*(3-2*t):0;
                    const ground=raw*(1-shore)+authored*shore;
                    const cut=ground-(s-report.bedDepthM),above=s-ground;
                    record.maximumRequiredCutM=Math.max(record.maximumRequiredCutM,cut);
                    record.maximumWaterAboveGroundM=Math.max(record.maximumWaterAboveGroundM,above);
                    if(cut>report.maxCutM)record.cutOverLimitSamples++;
                    if(above>report.maxWaterAboveGroundM)record.waterAboveGroundSamples++;
                }
            }
        }
        report.results.push(record);
        await writeFile(join(output,'report.json.tmp'),JSON.stringify(report,null,2));
        await rename(join(output,'report.json.tmp'),join(output,'report.json'));
        console.log(`${report.results.length}/${candidates.length} ${c.sourceKey}: cut failures ${record.cutOverLimitSamples}, existing-water mismatches ${record.suppliedWaterStageMismatchSamples}`);
    }
}finally{await browser.close();}
