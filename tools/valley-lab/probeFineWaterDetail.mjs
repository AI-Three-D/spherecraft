// Probe a 2 m grid around every 16 m point affected by the experimental
// water guard. These overlapping patches do not certify the full shoreline,
// runtime shader, LODs or drainage.
import {createHash} from 'node:crypto';
import {open,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';
const [deltaDir,auditPath,fineSample,output,exportArg,centerReportPath,sideArg]=process.argv.slice(2);
const side=sideArg===undefined?25:Number(sideArg);
if(!deltaDir||!auditPath||!fineSample||!output||(exportArg!==undefined&&exportArg!=='--export')||
   (centerReportPath!==undefined&&exportArg!=='--export')||!Number.isInteger(side)||side<25||side>1025||side%2!==1)
    throw new Error('Use COARSE_DELTA AUDIT.json FINE_SAMPLE OUTPUT.json [--export [PRIOR_DETAIL.json ODD_SIDE]]');
const sha=b=>createHash('sha256').update(b).digest('hex');
const deltaReportBytes=await readFile(join(deltaDir,'report.json')),meta=JSON.parse(deltaReportBytes);
const deltaBytes=await readFile(join(deltaDir,'delta.f32')),auditBytes=await readFile(auditPath),audit=JSON.parse(auditBytes);
const fineBytes=await readFile(fineSample),fineMeta=JSON.parse(await readFile(fineSample.replace(/\.f32$/,'.json')));
if(sha(deltaBytes)!==meta.deltaSHA256||audit.coarseSampleSHA256!==meta.sampleSHA256||audit.teacherSHA256!==meta.teacherSHA256||
   audit.fineSampleSHA256!==sha(fineBytes)||deltaBytes.byteLength!==meta.size**2*4)throw new Error('Input provenance mismatch');
let centres=audit.guarded.changedSamplePositionsSE;
if(!Array.isArray(centres)||centres.length!==audit.guarded.changedDrySamples)throw new Error('Missing changed sample positions');
const delta=Array.from(new Float32Array(deltaBytes.buffer.slice(deltaBytes.byteOffset,deltaBytes.byteOffset+deltaBytes.byteLength)));
if(centerReportPath){
    const previous=JSON.parse(await readFile(centerReportPath));
    if(previous.auditSHA256!==sha(auditBytes)||previous.deltaReportSHA256!==sha(deltaReportBytes)||previous.fineSampleSHA256!==sha(fineBytes))
        throw new Error('Prior detail report has different provenance');
    const selected=previous.patches.reduce((a,b)=>a.maxRestoredM>=b.maxRestoredM?a:b);
    if(!centres.some(x=>x[0]===selected.centerSE[0]&&x[1]===selected.centerSE[1]))throw new Error('Prior center not found in audit');
    centres=[selected.centerSE];
}
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js'),adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        const sampler=await createValleySampler(await adapter.requestDevice());
        window.auditFineWaterPatches=async({meta,delta,centres,exportSamples,side})=>{
            const lat=meta.lat*Math.PI/180,lon=meta.lon*Math.PI/180,R=meta.radiusM;
            const c=[Math.cos(lat)*Math.cos(lon),Math.sin(lat),Math.cos(lat)*Math.sin(lon)],east=[-Math.sin(lon),0,Math.cos(lon)],south=[Math.sin(lat)*Math.cos(lon),-Math.cos(lat),Math.sin(lat)*Math.sin(lon)];
            const direction=(s,e)=>{const a=c.map((v,k)=>v+south[k]*s/R+east[k]*e/R),n=Math.hypot(...a);return a.map(v=>v/n);};
            const deltaAt=(s,e)=>{
                const y=(s-meta.originSouthEastM[0])/meta.spacingM+(meta.size-1)/2,x=(e-meta.originSouthEastM[1])/meta.spacingM+(meta.size-1)/2;
                if(x<0||y<0||x>meta.size-1||y>meta.size-1)throw new Error('Patch exceeds teacher coverage');
                const x0=Math.floor(x),y0=Math.floor(y),x1=Math.min(x0+1,meta.size-1),y1=Math.min(y0+1,meta.size-1),fx=x-x0,fy=y-y0;
                return (delta[y0*meta.size+x0]*(1-fx)+delta[y0*meta.size+x1]*fx)*(1-fy)+(delta[y1*meta.size+x0]*(1-fx)+delta[y1*meta.size+x1]*fx)*fy;
            };
            const pitch=2,half=(side-1)/2,threshold=Math.tan(35*Math.PI/180),patches=[],
                packed=exportSamples?new Float32Array(centres.length*side*side*7):null;
            for(const [centerS,centerE] of centres){
                const center=direction(centerS,centerE),previous=sampler.lakeSurveyStats();sampler.prepareArea(center,Math.SQRT2*half*pitch+128);
                if((sampler.lakeSurveyStats().evictedRecent??0)!==(previous.evictedRecent??0))throw new Error('Lake table evicted records');
                const coords=new Float32Array(side*side*4),positions=[];
                for(let y=0;y<side;y++)for(let x=0;x<side;x++){
                    const s=centerS+(y-half)*pitch,e=centerE+(x-half)*pitch,d=direction(s,e),i=(y*side+x)*4;
                    coords[i]=d[0];coords[i+1]=d[1];coords[i+2]=d[2];positions.push([s,e]);
                }
                const v=new Float32Array(side*side*13);
                for(let first=0;first<side*side;first+=4096){const last=Math.min(side*side,first+4096);v.set(await sampler.read(coords.slice(first*4,last*4)),first*13);}
                const before=new Float64Array(side*side),unprotected=new Float64Array(side*side),guarded=new Float64Array(side*side),changed=new Uint8Array(side*side),
                    contained=new Uint8Array(side*side),floorLevels=new Float64Array(side*side);
                let originalWet=0,added=0,addedGuarded=0,maxRestored=0,inputDisagreement=0;
                function water(h,level,rel,slot){return h<=meta.seaLevelM||(slot>=0&&rel<1&&h<level);}
                for(let i=0;i<side*side;i++){
                    const k=i*13,raw=v[k],auth=v[k+1],level=v[k+2],rel=v[k+3],slot=v[k+4];
                    const source=water(auth,level,rel,slot),t=Math.max(0,Math.min(1,(rel-1.02)/.22)),shore=slot>=0?1-t*t*(3-2*t):0;
                    const h=source?auth:raw*(1-shore)+auth*shore,d=deltaAt(...positions[i]);
                    before[i]=h;unprotected[i]=source?auth:h+d;
                    let floor=meta.seaLevelM+.04;if(slot>=0&&rel<1)floor=Math.max(floor,level+.04);
                    if(packed)packed.set([h,h+d,source?1:0,floor,level,rel,slot],(patches.length*side*side+i)*7);
                    contained[i]=slot>=0&&rel<1?1:0;floorLevels[i]=floor;
                    guarded[i]=source?auth:Math.max(h+d,Math.min(h,floor));
                    changed[i]=guarded[i]-unprotected[i]>.001?1:0;maxRestored=Math.max(maxRestored,guarded[i]-unprotected[i]);
                    if(source)originalWet++;if(source!==water(h,level,rel,slot))inputDisagreement++;
                    if(!water(h,level,rel,slot)&&water(unprotected[i],level,rel,slot))added++;
                    if(!water(h,level,rel,slot)&&water(guarded[i],level,rel,slot))addedGuarded++;
                }
                let affectedPairs=0,newSteep=0,maxGuardedGrade=0,containmentTransitions=0,stageTransitions=0;
                for(let y=0;y<side;y++)for(let x=0;x<side;x++)for(const [dy,dx] of [[1,0],[0,1]]){
                    if(y+dy>=side||x+dx>=side)continue;const i=y*side+x,j=(y+dy)*side+x+dx;if(!changed[i]&&!changed[j])continue;
                    const a=Math.abs(unprotected[i]-unprotected[j])/pitch,b=Math.abs(guarded[i]-guarded[j])/pitch;
                    affectedPairs++;maxGuardedGrade=Math.max(maxGuardedGrade,b);if(a<=threshold&&b>threshold)newSteep++;
                    if(contained[i]!==contained[j])containmentTransitions++;
                    if(contained[i]&&contained[j]&&Math.abs(floorLevels[i]-floorLevels[j])>.04)stageTransitions++;
                }
                const k=(half*side+half)*13;
                patches.push({centerSE:[centerS,centerE],centerSample:Array.from(v.subarray(k,k+5)),originalWet,addedWet:added,guardedAddedWet:addedGuarded,
                    inputDisagreement,maxRestoredM:maxRestored,affectedPairs,newSteepPairs:newSteep,maxGuardedGrade,containmentTransitions,stageTransitions});
            }
            let binary='';
            if(packed){const bytes=new Uint8Array(packed.buffer);for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));}
            return {patches,packed:packed?btoa(binary):null};
        };
        return {radiusM:sampler.radius,seaLevelM:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radiusM!==meta.radiusM||info.seaLevelM!==meta.seaLevelM)throw new Error('Sampler world geometry differs');
    const evaluated=await page.evaluate(x=>window.auditFineWaterPatches(x),{meta,delta,centres,side,exportSamples:exportArg==='--export'}),patches=evaluated.patches;
    const fineView=new DataView(fineBytes.buffer,fineBytes.byteOffset,fineBytes.byteLength);let maxCenterError=0,mismatchedOwners=0;
    for(const patch of patches){
        const [s,e]=patch.centerSE,y=Math.round(s/fineMeta.spacing+(fineMeta.size-1)/2),x=Math.round(e/fineMeta.spacing+(fineMeta.size-1)/2);
        if(x<0||y<0||x>=fineMeta.size||y>=fineMeta.size)throw new Error('Center outside fine sample');
        const at=(y*fineMeta.size+x)*13*4;
        for(let i=0;i<4;i++){const expected=fineView.getFloat32(at+i*4,true),actual=patch.centerSample[i],tolerance=i===3?1e-5:.02;
            if(!Number.isFinite(expected)||!Number.isFinite(actual)||Math.abs(expected-actual)>tolerance)throw new Error('Independent center sample differs from recorded terrain');
            maxCenterError=Math.max(maxCenterError,Math.abs(expected-actual));}
        if((fineView.getFloat32(at+16,true)>=0)!==(patch.centerSample[4]>=0))mismatchedOwners++;
    }
    if(mismatchedOwners)throw new Error('Independent center water ownership differs');
    const paths=['tools/valley-lab/probeFineWaterDetail.mjs','valley_lab/sample.js','core/world/terrain-generator/lakeTable.js'];
    const sourceSHA256=Object.fromEntries(await Promise.all(paths.map(async p=>[p,sha(await readFile(p))])));
    let samples=null;
    if(evaluated.packed!==null){
        if(!output.endsWith('.json'))throw new Error('Output must end in .json to export samples');
        const path=output.slice(0,-5)+'.patches.f32',bytes=Buffer.from(evaluated.packed,'base64');
        await writeFile(path,bytes,{flag:'wx'});samples={path:path.split('/').at(-1),sha256:sha(bytes),stride:7,
            fields:['before','after','wet','dryFloor','lakeLevel','relativeExtent','lakeSlot']};
    }
    const result={scope:'overlapping 2 m diagnostic patches around 16 m affected samples; not full waterline or runtime',
        auditSHA256:sha(auditBytes),deltaReportSHA256:sha(deltaReportBytes),fineSampleSHA256:sha(fineBytes),worldFingerprint:info.worldFingerprint,sourceSHA256,
        patchSpacingM:2,patchWidthM:(side-1)*2,patchCount:patches.length,maxCenterError,samples,
        maxCoarseDowncutM:Math.max(0,...delta.map(v=>-v)),
        maxCoarseAbsDeltaM:Math.max(0,...delta.map(v=>Math.abs(v))),
        summary:{addedWetSamples:patches.reduce((a,p)=>a+p.addedWet,0),guardedAddedWetSamples:patches.reduce((a,p)=>a+p.guardedAddedWet,0),
            newlySteepPairs:patches.reduce((a,p)=>a+p.newSteepPairs,0),maxGuardedGrade:Math.max(...patches.map(p=>p.maxGuardedGrade)),
            maxRestoredM:Math.max(...patches.map(p=>p.maxRestoredM)),inputDisagreement:patches.reduce((a,p)=>a+p.inputDisagreement,0),
            containmentTransitions:patches.reduce((a,p)=>a+p.containmentTransitions,0),stageTransitions:patches.reduce((a,p)=>a+p.stageTransitions,0)},patches};
    await writeFile(output,JSON.stringify(result,null,2),{flag:'wx'});console.log(JSON.stringify(result.summary,null,2));
}finally{await browser.close();}
