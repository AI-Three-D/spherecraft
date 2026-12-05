// Verify coarse candidate paths. This is not the required fine 2 m river audit.
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cellDir,makeNeighbors} from '../../core/world/hydrology/waterGraph.js';

const [input,run,budgetFile,output]=process.argv.slice(2);
if(!input||!run||!budgetFile||!output)throw new Error('Use INPUT CANDIDATE_RUN LAKE_BUDGET OUTPUT');
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifestBytes=await readFile(join(input,'manifest.json')),m=JSON.parse(manifestBytes);
const summary=JSON.parse(await readFile(join(run,'summary.json'))),data=await readFile(join(run,'connections.json'));
const budget=JSON.parse(await readFile(budgetFile));
const settings=summary.settings??{maxCutM:24,maxWaterAboveGroundM:2,maxSlope:.1};
if(summary.inputManifestSHA256!==sha(manifestBytes)||budget.inputManifestSHA256!==sha(manifestBytes)||
    summary.filesSHA256['connections.json']!==sha(data))throw new Error('Input or candidate provenance mismatch');
const fields={};for(const name of ['height.f32','kind.u8','stage.f32','lake-index.u32']){
    const b=await readFile(join(input,name));if(sha(b)!==m.filesSHA256[name])throw new Error(`Corrupt ${name}`);fields[name]=b;
}
const array=(name,Type)=>{const b=fields[name];return new Type(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));};
const height=array('height.f32',Float32Array),kind=fields['kind.u8'],stage=array('stage.f32',Float32Array),
    owner=array('lake-index.u32',Uint32Array),neighbors=makeNeighbors(m.faceSize);
const inputs=JSON.parse(data),balances=new Map(budget.records.map(b=>[b.index,b.balanceM3PerYear]));
const errors=[],counts={positivePartialBalance:0,nonPositivePartialBalance:0,unknownBalance:0};
let checked=0,maxCut=0,maxAbove=0,maxSlope=0,maxUphill=0;
for(const c of inputs.connections){
    if(c.status!=='candidate')continue;
    checked++;
    if(c.path.length<2||c.path.length!==c.stages.length){errors.push(`${c.sourceKey}: invalid path`);continue;}
    const first=c.path[0],last=c.path.at(-1);
    if(kind[first]!==1||owner[first]!==c.source||Math.abs(stage[first]-c.stages[0])>.04)errors.push(`${c.sourceKey}: source water mismatch`);
    if((c.target===0?kind[last]!==2:kind[last]!==1||owner[last]!==c.target)||Math.abs(stage[last]-c.stages.at(-1))>.04)errors.push(`${c.sourceKey}: target water mismatch`);
    for(let i=1;i<c.path.length;i++){
        const a=c.path[i-1],b=c.path[i],s0=c.stages[i-1],s1=c.stages[i],ns=neighbors(a);
        if(!ns.list.subarray(0,ns.count).includes(b))errors.push(`${c.sourceKey}: non-neighbour edge`);
        const d0=cellDir(a,m.faceSize),d1=cellDir(b,m.faceSize);
        const distance=m.radiusM*Math.hypot(d0[0]-d1[0],d0[1]-d1[1],d0[2]-d1[2]);
        maxSlope=Math.max(maxSlope,(s0-s1)/distance);maxUphill=Math.max(maxUphill,s1-s0);
        if(i<c.path.length-1){
            if(kind[b]!==0)errors.push(`${c.sourceKey}: unexpected intermediate water`);
            maxCut=Math.max(maxCut,height[b]-s1);maxAbove=Math.max(maxAbove,s1-height[b]);
        }
    }
    const balance=balances.get(c.source);
    if(balance===null||balance===undefined)counts.unknownBalance++;
    else if(balance>0)counts.positivePartialBalance++;
    else counts.nonPositivePartialBalance++;
}
if(maxCut>settings.maxCutM+1e-6||maxAbove>settings.maxWaterAboveGroundM+1e-6||maxSlope>settings.maxSlope+1e-9||maxUphill>.04)errors.push('Coarse stage constraints exceeded');
const result={scope:'coarse candidate path audit only; no fine river field, complete water balance, or publication',
    checked,errors,maxCutM:maxCut,maxWaterAboveSampledGroundM:maxAbove,maxSlope,maxUphillM:maxUphill,
    partialLakeBalanceCounts:counts,unobservedLakeRecords:inputs.unobserved.length,
    inputManifestSHA256:sha(manifestBytes),candidateSHA256:sha(data),budgetSHA256:sha(await readFile(budgetFile))};
await writeFile(output,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
if(errors.length)process.exitCode=1;
