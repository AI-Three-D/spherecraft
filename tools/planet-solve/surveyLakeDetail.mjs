// Sample an authored lake and its surroundings, with stable water ownership.
// This exports observations only; it does not infer a catchment or outlet.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';

const [waterDir,indexArg,pitchArg,output,halfArg]=process.argv.slice(2);
const index=Number(indexArg),pitch=Number(pitchArg);
const requestedHalf=halfArg===undefined?0:Number(halfArg);
if(!waterDir||!output||!Number.isInteger(index)||index<1||!Number.isFinite(pitch)||pitch<=0)
    throw new Error('Use WATER_EXPORT LAKE_INDEX PITCH_M OUTPUT_DIR [MIN_HALF_WIDTH_M]');
if(!Number.isFinite(requestedHalf)||requestedHalf<0)throw new Error('Invalid minimum half width');
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifestBytes=await readFile(join(waterDir,'manifest.json')),manifest=JSON.parse(manifestBytes);
const lakeBytes=await readFile(join(waterDir,'lakes.json'));
if(sha(lakeBytes)!==manifest.filesSHA256['lakes.json'])throw new Error('Water export checksum mismatch');
const lakes=JSON.parse(lakeBytes),record=lakes.find(x=>x.index===index),ids=new Map(lakes.map(x=>[x.key,x.index]));
if(!record||ids.size!==lakes.length)throw new Error('Lake record is absent or ambiguous');
const sourcePaths=['tools/planet-solve/surveyLakeDetail.mjs','valley_lab/sample.js',
    'core/world/terrain-generator/lakeCellShape.js','core/world/terrain-generator/lakeTable.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    await page.goto(new URL('probe.html',labUrl).href);
    const meta=await page.evaluate(async({record,pitch,requestedHalf})=>{
        const {createValleySampler}=await import('/valley_lab/sample.js');
        const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        const sampler=await createValleySampler(await adapter.requestDevice()),shape=record.shape,R=sampler.radius;
        const reach=shape.extent*1.05+(record.uC+.25*shape.ks)*shape.stretch;
        const half=Math.max(Math.ceil(reach/pitch)+2,Math.ceil(requestedHalf/pitch)),side=2*half+1,surveyRadius=Math.SQRT2*half*pitch+128;
        if(!Number.isFinite(reach)||reach<=0||surveyRadius>16000||side**2>4000000)throw new Error('Invalid bounded survey');
        const previous=sampler.lakeSurveyStats();sampler.prepareArea(record.centre,surveyRadius);
        if((sampler.lakeSurveyStats().evictedRecent??0)!==(previous.evictedRecent??0))throw new Error('Lake table evicted records');
        window.readLakeDetail=async(first,last)=>{
            const dirs=new Float32Array((last-first)*4);
            for(let i=first;i<last;i++){
                const y=Math.floor(i/side)-half,x=i%side-half;
                const d=record.centre.map((v,k)=>v+(record.a1[k]*x+record.a2[k]*y)*pitch/R),l=Math.hypot(...d),j=(i-first)*4;
                dirs[j]=d[0]/l;dirs[j+1]=d[1]/l;dirs[j+2]=d[2]/l;
            }
            const values=await sampler.read(dirs),bytes=new Uint8Array(values.buffer);let binary='';
            for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
            return btoa(binary);
        };
        return {size:side,spacingM:pitch,radiusM:R,seaLevelM:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint,
            centre:record.centre,a1:record.a1,a2:record.a2,reachM:reach,keys:sampler.lakeRecordKeys()};
    },{record,pitch,requestedHalf});
    if(meta.radiusM!==manifest.radiusM||meta.seaLevelM!==manifest.seaLevelM||meta.worldFingerprint!==manifest.worldFingerprint)
        throw new Error('Survey and water export describe different worlds');
    const slots=new Map(meta.keys),sample=Buffer.alloc(meta.size**2*13*4),owner=Buffer.alloc(meta.size**2*4);
    let targetWet=0,targetBoundaryWet=0,otherWet=0,seaWet=0,maxLevelError=0;
    for(let first=0;first<meta.size**2;first+=24576){
        const last=Math.min(meta.size**2,first+24576),b=Buffer.from(await page.evaluate((a,z)=>window.readLakeDetail(a,z),first,last),'base64');
        if(b.length!==(last-first)*13*4)throw new Error('Bad sampler response');
        b.copy(sample,first*13*4);const values=new DataView(b.buffer,b.byteOffset,b.byteLength);
        for(let i=first;i<last;i++){
            const k=(i-first)*13*4,auth=values.getFloat32(k+4,true),level=values.getFloat32(k+8,true),
                rel=values.getFloat32(k+12,true),slot=values.getFloat32(k+16,true);
            if(![auth,level,rel,slot].every(Number.isFinite))throw new Error('Nonfinite water sample');
            if(auth<=meta.seaLevelM){seaWet++;continue;}
            if(slot>=0&&rel<1&&auth<level){
                const id=ids.get(slots.get(slot));if(!Number.isInteger(id)||id<1)throw new Error('Wet owner absent from water export');
                owner.writeUInt32LE(id,i*4);
                if(id===index){targetWet++;maxLevelError=Math.max(maxLevelError,Math.abs(level-record.level));
                    const row=Math.floor(i/meta.size),col=i%meta.size;
                    if(row===0||col===0||row===meta.size-1||col===meta.size-1)targetBoundaryWet++;
                }else otherWet++;
            }
        }
    }
    if(!targetWet||maxLevelError>.04)throw new Error('Lake missing from fine sample or stage differs');
    const now=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
    if(JSON.stringify(now)!==JSON.stringify(sourceSHA256))throw new Error('Survey source changed');
    delete meta.keys;
    const report={scope:'sampled lake and surroundings only; extent between samples, catchment and outlet remain unverified',
        ...meta,index,key:record.key,levelM:record.level,waterManifestSHA256:sha(manifestBytes),sourceSHA256,
        filesSHA256:{'sample.f32':sha(sample),'owner.u32':sha(owner)},targetWetSamples:targetWet,
        targetBoundaryWetSamples:targetBoundaryWet,otherWetSamples:otherWet,seaWetSamples:seaWet,maxLevelErrorM:maxLevelError};
    await mkdir(output,{recursive:false});await writeFile(join(output,'sample.f32'),sample);
    await writeFile(join(output,'owner.u32'),owner);await writeFile(join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify(report,null,2));
}finally{await browser.close();}
