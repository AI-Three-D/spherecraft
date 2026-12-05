// Survey lake records not hit by the coarse planet water sample. A hit proves
// sampled water exists; zero hits do not prove the record has no wet area.
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';

const [exportDir,output]=process.argv.slice(2);
if(!exportDir||!output)throw new Error('Use AUTHORED_WATER_EXPORT OUTPUT.json');
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifestBytes=await readFile(join(exportDir,'manifest.json')),manifest=JSON.parse(manifestBytes);
const lakesBytes=await readFile(join(exportDir,'lakes.json')),indicesBytes=await readFile(join(exportDir,'lake-index.u32'));
if(sha(lakesBytes)!==manifest.filesSHA256['lakes.json']||sha(indicesBytes)!==manifest.filesSHA256['lake-index.u32'])throw new Error('Water export checksum mismatch');
const ids=new Uint32Array(indicesBytes.buffer.slice(indicesBytes.byteOffset,indicesBytes.byteOffset+indicesBytes.byteLength));
const seen=new Set(ids),unobserved=JSON.parse(lakesBytes).filter(l=>!seen.has(l.index));
if(unobserved.length!==manifest.unsampledLakeRecords)throw new Error('Unobserved lake count mismatch');
const sourcePaths=['tools/planet-solve/surveyUnobservedLakeCores.mjs','core/world/terrain-generator/lakeCellShape.js',
    'core/world/terrain-generator/lakeTable.js','core/world/hydrology/waterGraph.js','valley_lab/sample.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js');
        const {dirToCell}=await import('/core/world/hydrology/waterGraph.js');
        const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'}),sampler=await createValleySampler(await adapter.requestDevice());
        window.surveyLakeCore=async({record,pitch,faceSize})=>{
            const R=sampler.radius,s=record.shape,reach=s.extent*1.05+(record.uC+.25*s.ks)*s.stretch;
            const half=Math.ceil(reach/pitch),side=2*half+1,surveyRadius=Math.SQRT2*half*pitch+128;
            if(!Number.isFinite(reach)||reach<=0||surveyRadius>16000)throw new Error('Invalid bounded survey radius');
            const prior=sampler.lakeSurveyStats();sampler.prepareArea(record.centre,surveyRadius);
            if((sampler.lakeSurveyStats().evictedRecent??0)!==(prior.evictedRecent??0))throw new Error('Lake table evicted records');
            const dirs=new Float32Array(side*side*4);
            for(let y=-half;y<=half;y++)for(let x=-half;x<=half;x++){
                const d=record.centre.map((v,k)=>v+(record.a1[k]*x+record.a2[k]*y)*pitch/R),l=Math.hypot(...d),i=((y+half)*side+x+half)*4;
                dirs[i]=d[0]/l;dirs[i+1]=d[1]/l;dirs[i+2]=d[2]/l;
            }
            const keys=new Map(sampler.lakeRecordKeys()),cells=new Map();let matching=0,other=0,ocean=0,maxLevelError=0,representative=null;
            for(let first=0;first<side*side;first+=4096){const last=Math.min(side*side,first+4096),v=await sampler.read(dirs.slice(first*4,last*4));
                for(let i=first;i<last;i++){const k=(i-first)*13,h=v[k+1],level=v[k+2],rel=v[k+3],slot=v[k+4];
                    if(h<=sampler.seaLevel){ocean++;continue;}
                    if(slot>=0&&rel<1&&h<level){const key=keys.get(slot);if(key===undefined)throw new Error('Unknown sampled owner');
                        if(key===record.key){matching++;maxLevelError=Math.max(maxLevelError,Math.abs(level-record.level));
                            const d=Array.from(dirs.subarray(i*4,i*4+3)),cell=dirToCell(d,faceSize);
                            cells.set(cell,(cells.get(cell)??0)+1);if(representative===null)representative=d;
                        }else other++;}
                }
            }
            return {reachM:reach,side,samples:side*side,matchingWetSamples:matching,otherLakeSamples:other,oceanSamples:ocean,maxLevelErrorM:maxLevelError,
                representativeDirection:representative,coarseCells:[...cells].sort((a,b)=>a[0]-b[0]).map(([cell,samples])=>({cell,samples}))};
        };
        return {radiusM:sampler.radius,seaLevelM:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radiusM!==manifest.radiusM||info.seaLevelM!==manifest.seaLevelM||info.worldFingerprint!==manifest.worldFingerprint)throw new Error('Water sampler world mismatch');
    const results=[];
    for(const lake of unobserved){
        const sample=await page.evaluate(x=>window.surveyLakeCore(x),{record:lake,pitch:16,faceSize:manifest.N*manifest.S});
        results.push({index:lake.index,key:lake.key,tier:lake.tier,levelM:lake.level,...sample});
        console.log(`${results.length}/${unobserved.length} ${lake.key}: ${sample.matchingWetSamples} matching wet samples`);
    }
    const now=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
    if(JSON.stringify(now)!==JSON.stringify(sourceSHA256))throw new Error('Survey source changed');
    const result={scope:'16 m sampled lake cores missing from the coarse survey; zero hits remain unresolved, not proof of absence',
        worldFingerprint:manifest.worldFingerprint,waterManifestSHA256:sha(manifestBytes),sourceSHA256,spacingM:16,results,
        summary:{records:results.length,withMatchingWetSample:results.filter(x=>x.matchingWetSamples>0).length,
            withoutMatchingWetSample:results.filter(x=>x.matchingWetSamples===0).length,
            wetSamples:results.reduce((a,x)=>a+x.matchingWetSamples,0)}};
    await writeFile(output,JSON.stringify(result,null,2),{flag:'wx'});console.log(JSON.stringify(result.summary));
}finally{await browser.close();}
