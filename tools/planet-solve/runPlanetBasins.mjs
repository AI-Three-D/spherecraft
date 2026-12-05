// Whole-planet climate-aware basin proposals. Does not publish water or rivers.
import { createHash } from 'node:crypto';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { proposePlanetBasins } from './planetBasins.js';

const [input,output]=process.argv.slice(2);
if(!input||!output)throw new Error('Use INPUT OUTPUT');
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifestBytes=await readFile(join(input,'manifest.json')),manifest=JSON.parse(manifestBytes),fields={};
for(const [name,expected] of Object.entries(manifest.filesSHA256)){
    const b=await readFile(join(input,name));if(sha(b)!==expected)throw new Error(`Corrupt source field ${name}`);fields[name]=b;
}
const f32=name=>{const b=fields[name];return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));};
const start=performance.now();
const result=proposePlanetBasins({N:manifest.faceSize,radiusM:manifest.radiusM,height:f32('height.f32'),
    waterKind:fields['kind.u8'],waterLevel:f32('stage.f32'),runoff:f32('runoff.f32'),
    lakeNetEvaporation:f32('lake-net-evaporation.f32')});
await mkdir(output,{recursive:false});
const bytes=a=>Buffer.from(a.buffer,a.byteOffset,a.byteLength);
const files={'filled.f64':bytes(result.filled),'component.i32':bytes(result.component),
    'parent.i32':bytes(result.parent),'discharge.f64':bytes(result.discharge),
    'basins.json':Buffer.from(JSON.stringify(result.basins))};
for(const [name,b] of Object.entries(files))await writeFile(join(output,name),b);
const sourcePaths=['tools/planet-solve/runPlanetBasins.mjs','tools/planet-solve/planetBasins.js','core/world/hydrology/waterGraph.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(sourcePaths.map(async path=>[path,sha(await readFile(path))])));
const states={terminal:0,overflow:0,dry:0},summaryRates={sumOfBasinOutflowsM3PerYear:0,netEvaporationM3PerYear:0};
for(const basin of result.basins){
    states[basin.state]++;if(basin.estimatedStageM===null)states.dry++;
    // A flow can cross several basins, so this is throughput, not the
    // planet's total source or sink water.
    summaryRates.sumOfBasinOutflowsM3PerYear+=basin.outflowM3PerYear;
    summaryRates.netEvaporationM3PerYear+=basin.estimatedNetEvaporationM3PerYear;
}
const summary={scope:'candidate basin budgets only; no generated water or verified outlet geometry',
    N:manifest.faceSize,radiusM:manifest.radiusM,worldFingerprint:manifest.worldFingerprint,
    inputManifestSHA256:sha(manifestBytes),sourceSHA256,filesSHA256:Object.fromEntries(Object.entries(files).map(([k,b])=>[k,sha(b)])),
    proposedBasins:result.basins.length,states,summaryRates,
    seconds:(performance.now()-start)/1000,peakRssMiB:process.memoryUsage.rss()/1024**2};
await writeFile(join(output,'summary.json'),JSON.stringify(summary,null,2));
console.log(JSON.stringify(summary,null,2));
