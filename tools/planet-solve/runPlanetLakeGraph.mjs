// Probe globally anchored lake-connection candidates. No rivers are published.
import { createHash } from 'node:crypto';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { proposeLakeConnections } from './planetLakeGraph.js';

const [input,water,output]=process.argv.slice(2);
if(!input||!water||!output)throw new Error('Use INPUT WATER_EXPORT OUTPUT');
const sha=b=>createHash('sha256').update(b).digest('hex');
const mBytes=await readFile(join(input,'manifest.json')),m=JSON.parse(mBytes);
const wBytes=await readFile(join(water,'manifest.json')),w=JSON.parse(wBytes);
if(m.waterManifestSHA256!==sha(wBytes)||!m.worldFingerprint||m.worldFingerprint!==w.worldFingerprint)throw new Error('World or water provenance mismatch');
const fields={};
for(const [name,expected] of Object.entries(m.filesSHA256)){
    const b=await readFile(join(input,name));if(sha(b)!==expected)throw new Error(`Corrupt input ${name}`);fields[name]=b;
}
const lakes=await readFile(join(water,'lakes.json'));
if(sha(lakes)!==w.filesSHA256['lakes.json'])throw new Error('Corrupt lake records');
const f32=name=>{const b=fields[name];return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));};
const u32=name=>{const b=fields[name];return new Uint32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));};
const settings={maxCutM:24,maxLengthM:32800,minDropM:.1,maxWaterAboveGroundM:2,maxSlope:.1,minSlope:0};
const start=performance.now(),result=proposeLakeConnections({N:m.faceSize,radiusM:m.radiusM,height:f32('height.f32'),
    waterKind:fields['kind.u8'],waterLevel:f32('stage.f32'),lakeIndex:u32('lake-index.u32'),
    lakes:JSON.parse(lakes),seaLevelM:m.seaLevelM,...settings});
await mkdir(output,{recursive:false});
const data=Buffer.from(JSON.stringify({connections:result.connections,unobserved:result.unobserved}));
await writeFile(join(output,'connections.json'),data);
const paths=['tools/planet-solve/runPlanetLakeGraph.mjs','tools/planet-solve/planetLakeGraph.js','core/world/hydrology/waterGraph.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(paths.map(async p=>[p,sha(await readFile(p))])));
const summary={scope:'potential connections only: no flow budget, fine river geometry, or water publication',
    worldFingerprint:m.worldFingerprint,inputManifestSHA256:sha(mBytes),waterManifestSHA256:sha(wBytes),
    sourceSHA256,settings,filesSHA256:{'connections.json':sha(data)},...result.summary,
    seconds:(performance.now()-start)/1000,peakRssMiB:process.memoryUsage.rss()/1024**2};
await writeFile(join(output,'summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
