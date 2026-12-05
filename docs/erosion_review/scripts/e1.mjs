import { readFileSync } from 'node:fs';
import { createGrid, drainage, evolve, waterFeatures } from './landscape.mjs';
import { compareTerrain, riverCandidates } from './metrics.mjs';
import { createPredictor, FEATURE_COUNT, setAge, terrainFeatures } from './model.mjs';
const S='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad/data';
const meta=JSON.parse(readFileSync(S+'/metadata.json')); const grid=createGrid(161,32,meta.seaLevel);
const rd=n=>{const b=readFileSync(`${S}/${n}.f32`);return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));};
const model=JSON.parse(readFileSync('/Users/okkokauhanen/work/sphere/spherecraft/neural_terrain_lab/model-v3.json'));
const pred=createPredictor(model);
const solved=h=>{const f=drainage(grid,h);return {height:h,...waterFeatures(grid,h,f)};};
const agg={};
const add=(name,s)=>{(agg[name]??=[]).push(s);};
const N=8;
const all=[];
for(let i=0;i<N;i++){
  const proto=rd(`holdout-${i}`), rune=rd(`holdout-${i}-runevision`);
  const flow0=drainage(grid,proto,undefined,true);
  const T=evolve(grid,proto,{initialFlow:flow0}); const tw=waterFeatures(grid,T.height,T.flow);
  const score=h=>compareTerrain(grid,16,T.height,h,tw,solved(h));
  add('proto',score(proto)); add('runevision',score(rune));
  const f=terrainFeatures(grid,proto,flow0); setAge(f,1.6);
  const o=new Float32Array(2); const st=Float32Array.from(proto,(h,c)=>{pred(f,c*FEATURE_COUNT,o,0);return h+o[0];});
  add('student',score(st));
  // trivial: diffusion only (teacher with rivers switched off), and gaussian-ish
  add('diffusion only (K=0)',score(evolve(grid,proto,{initialFlow:flow0,K:0}).height));
  add('rivers only (D=0)',score(evolve(grid,proto,{initialFlow:flow0,D:0}).height));
  for(const steps of [1,2,3,4,6,10]){
    const t0=performance.now(); const h=evolve(grid,proto,{initialFlow:flow0,steps}).height; const ms=performance.now()-t0;
    const sc=score(h); sc.ms=ms; add(`teacher ${steps} step(s)`,sc);
  }
  all.push({T:tw,proto,h:T.height});
}
// chance level for river F1: teacher rivers from region i scored against teacher rivers from region j (mask flipped)
let ch=[];
for(let i=0;i<N;i++)for(let j=0;j<N;j++){ if(i===j)continue;
  for(const flip of [0,1,2]){ const river=new Uint8Array(grid.count);
    for(let y=0;y<161;y++)for(let x=0;x<161;x++){const X=flip&1?160-x:x,Y=flip&2?160-y:y;river[y*161+x]=all[j].T.river[Y*161+X];}
    const s=compareTerrain(grid,16,all[i].h,all[i].h,all[i].T,{river,level:all[i].T.level}); ch.push(s.riverF1);} }
const mean=(a,k)=>{const v=a.map(r=>r[k]).filter(x=>x!=null);return v.reduce((s,x)=>s+x,0)/v.length;};
console.log('chance river F1 (another region\'s rivers):',(ch.filter(x=>x!=null).reduce((a,b)=>a+b)/ch.length).toFixed(3));
for(const [k,a] of Object.entries(agg)) console.log(k.padEnd(24),'mae',mean(a,'mae').toFixed(1).padStart(5),'slope',mean(a,'slopeError').toFixed(3),'riverF1',mean(a,'riverF1').toFixed(2),'lakeIoU',mean(a,'lakeIoU').toFixed(2),a[0].ms?('ms '+mean(a,'ms').toFixed(0)):'' );
