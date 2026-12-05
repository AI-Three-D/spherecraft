// Independently resample one recorded wet position per small lake and audit
// sampled footprints against the unchanged coarse parent grid.
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {dirToCell} from '../../core/world/hydrology/waterGraph.js';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';
const [surveyPath,parentDir,output]=process.argv.slice(2);
if(!surveyPath||!parentDir||!output)throw new Error('Use SURVEY.json PARENT OUTPUT.json');
const sha=b=>createHash('sha256').update(b).digest('hex');
const surveyBytes=await readFile(surveyPath),survey=JSON.parse(surveyBytes),manifestBytes=await readFile(join(parentDir,'manifest.json')),manifest=JSON.parse(manifestBytes);
const kind=await readFile(join(parentDir,'kind.u8'));
if(survey.worldFingerprint!==manifest.worldFingerprint||sha(kind)!==manifest.filesSHA256['kind.u8']||kind.length!==6*manifest.faceSize**2)
    throw new Error('Parent and survey provenance mismatch');
const occupied=new Map(),reports=[];
for(const lake of survey.results){
    if(!Array.isArray(lake.representativeDirection)||lake.representativeDirection.length!==3||!lake.matchingWetSamples)throw new Error('Missing representative wet point');
    const rep=dirToCell(lake.representativeDirection,manifest.faceSize);
    if(!lake.coarseCells.some(x=>x.cell===rep))throw new Error('Representative is outside its sampled parent cells');
    for(const {cell,samples} of lake.coarseCells){
        if(!Number.isInteger(cell)||cell<0||cell>=kind.length||!Number.isInteger(samples)||samples<=0)throw new Error('Invalid sampled parent cell');
        const owners=occupied.get(cell)??new Set();owners.add(lake.index);occupied.set(cell,owners);
    }
}
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js'),adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        const sampler=await createValleySampler(await adapter.requestDevice());
        window.auditLakePoint=async dir=>{
            const previous=sampler.lakeSurveyStats();sampler.prepareArea(dir,128);
            if((sampler.lakeSurveyStats().evictedRecent??0)!==(previous.evictedRecent??0))throw new Error('Lake table evicted records');
            const value=await sampler.read(new Float32Array([...dir,0])),slot=value[4],key=slot>=0?new Map(sampler.lakeRecordKeys()).get(slot):null;
            return {key,level:value[2],wet:value[1]>sampler.seaLevel&&slot>=0&&value[3]<1&&value[1]<value[2]};
        };
        return {radiusM:sampler.radius,seaLevelM:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radiusM!==manifest.radiusM||info.seaLevelM!==manifest.seaLevelM||info.worldFingerprint!==manifest.worldFingerprint)throw new Error('Independent sampler world mismatch');
    for(const lake of survey.results){
        const r=await page.evaluate(d=>window.auditLakePoint(d),lake.representativeDirection);
        reports.push({index:lake.index,key:lake.key,wet:r.wet,ownerMatches:r.key===lake.key,levelErrorM:Math.abs(r.level-lake.levelM)});
    }
    const countWet=[...occupied.keys()].filter(c=>kind[c]!==0).length,shared=[...occupied.values()].filter(s=>s.size>1).length;
    const result={scope:'independent representative-point audit and sampled parent-cell overlap; not complete lake areas, catchments, or an authoritative solve',
        surveySHA256:sha(surveyBytes),parentManifestSHA256:sha(manifestBytes),worldFingerprint:manifest.worldFingerprint,
        auditSourceSHA256:sha(await readFile('tools/planet-solve/auditUnobservedLakeCores.mjs')),
        summary:{records:reports.length,matchingWetPoints:reports.filter(r=>r.wet&&r.ownerMatches&&r.levelErrorM<=.04).length,
            sampledParentCells:occupied.size,parentCellsWithWetCentre:countWet,cellsSharedByTheseLakes:shared,
            maxLevelErrorM:Math.max(...reports.map(r=>r.levelErrorM))},results:reports};
    await writeFile(output,JSON.stringify(result,null,2),{flag:'wx'});console.log(JSON.stringify(result.summary));
}finally{await browser.close();}
