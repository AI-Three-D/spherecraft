// Re-sample a fingerprinted site's existing lake owners and map ephemeral
// GPU slots to stable records from a specific authored-water export.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';
const [samplePath,waterDir,output]=process.argv.slice(2);
if(!samplePath||!waterDir||!output)throw new Error('Use SITE.f32 WATER_EXPORT OUTPUT_DIR');
const sha=b=>createHash('sha256').update(b).digest('hex');
const sample=await readFile(samplePath),siteMetaBytes=await readFile(samplePath.replace(/\.f32$/,'.json')),site=JSON.parse(siteMetaBytes);
const manifestBytes=await readFile(join(waterDir,'manifest.json')),manifest=JSON.parse(manifestBytes),lakeBytes=await readFile(join(waterDir,'lakes.json'));
if(!Number.isInteger(site.size)||site.size<3||sample.length!==site.size**2*13*4||
   site.worldFingerprint!==manifest.worldFingerprint||sha(lakeBytes)!==manifest.filesSHA256['lakes.json'])throw new Error('Site and water export do not match');
const byKey=new Map(JSON.parse(lakeBytes).map(l=>[l.key,l.index]));
if(byKey.size!==JSON.parse(lakeBytes).length)throw new Error('Duplicate stable lake keys');
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async({site})=>{
        const {createValleySampler}=await import('/valley_lab/sample.js'),adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        const sampler=await createValleySampler(await adapter.requestDevice()),previous=sampler.lakeSurveyStats();
        const dirs=sampler.prepare(site,site.size,site.spacing);
        if((sampler.lakeSurveyStats().evictedRecent??0)!==(previous.evictedRecent??0))throw new Error('Lake table evicted records');
        window.readOwnerChunk=async(first,last)=>{
            const out=await sampler.read(dirs.subarray(first*4,last*4)),bytes=new Uint8Array(out.buffer);let binary='';
            for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(binary);
        };
        return {radiusM:sampler.radius,seaLevelM:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint,keys:sampler.lakeRecordKeys()};
    },{site});
    if(info.radiusM!==site.radius||info.seaLevelM!==site.seaLevel||info.worldFingerprint!==site.worldFingerprint)throw new Error('Sampler world differs');
    const slots=new Map(info.keys),owner=Buffer.alloc(site.size**2*4),original=new DataView(sample.buffer,sample.byteOffset,sample.byteLength);
    let wetSamples=0,maxHeightError=0,maxLevelError=0,maxRelativeError=0;
    for(let first=0;first<site.size**2;first+=24576){
        const last=Math.min(site.size**2,first+24576),b=Buffer.from(await page.evaluate((a,z)=>window.readOwnerChunk(a,z),first,last),'base64');
        const sampled=new DataView(b.buffer,b.byteOffset,b.byteLength);
        if(b.length!==(last-first)*13*4)throw new Error('Bad sampler response');
        for(let i=first;i<last;i++){
            const old=i*13*4,k=(i-first)*13*4;
            const oldRaw=original.getFloat32(old,true),oldAuth=original.getFloat32(old+4,true),oldLevel=original.getFloat32(old+8,true),oldRel=original.getFloat32(old+12,true),oldSlot=original.getFloat32(old+16,true);
            const raw=sampled.getFloat32(k,true),auth=sampled.getFloat32(k+4,true),level=sampled.getFloat32(k+8,true),rel=sampled.getFloat32(k+12,true),slot=sampled.getFloat32(k+16,true);
            if(![oldRaw,oldAuth,oldLevel,oldRel,raw,auth,level,rel].every(Number.isFinite))throw new Error('Nonfinite terrain sample');
            maxHeightError=Math.max(maxHeightError,Math.abs(raw-oldRaw),Math.abs(auth-oldAuth));
            const oldOcean=oldAuth<=site.seaLevel,oldWet=!oldOcean&&oldSlot>=0&&oldRel<1&&oldAuth<oldLevel;
            const ocean=auth<=site.seaLevel,wet=!ocean&&slot>=0&&rel<1&&auth<level;
            if(ocean!==oldOcean||wet!==oldWet)throw new Error('Resampled water mask differs');
            if(slot>=0&&oldSlot>=0){maxLevelError=Math.max(maxLevelError,Math.abs(level-oldLevel));maxRelativeError=Math.max(maxRelativeError,Math.abs(rel-oldRel));}
            if(wet){const key=slots.get(slot),id=byKey.get(key);if(!Number.isInteger(id)||id<1)throw new Error('Wet lake owner absent from export');
                owner.writeUInt32LE(id,i*4);wetSamples++;}
        }
    }
    if(maxHeightError>.02||maxLevelError>.04||maxRelativeError>1e-4)throw new Error('Resampled site differs from its stored terrain');
    const sourcePaths=['tools/valley-lab/sampleSiteLakeOwners.mjs','valley_lab/sample.js','core/world/terrain-generator/lakeTable.js'];
    const sourceSHA256=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
    const report={scope:'stable lake ownership of a single sampled site; no lake outlet or water budget',
        sampleSHA256:sha(sample),siteMetadataSHA256:sha(siteMetaBytes),waterManifestSHA256:sha(manifestBytes),worldFingerprint:site.worldFingerprint,
        ownerSHA256:sha(owner),sourceSHA256,size:site.size,wetLakeSamples:wetSamples,
        uniqueLakeOwners:new Set(Array.from({length:site.size**2},(_,i)=>owner.readUInt32LE(i*4)).filter(x=>x>0)).size,
        maxHeightErrorM:maxHeightError,maxLevelErrorM:maxLevelError,maxRelativeError};
    await mkdir(output,{recursive:false});await writeFile(join(output,'owner.u32'),owner);await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));
}finally{await browser.close();}
