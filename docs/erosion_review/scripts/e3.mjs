import { readFileSync } from 'node:fs';
import { createGrid, drainage, evolve, waterFeatures } from './landscape.mjs';
import { compareTerrain } from './metrics.mjs';
import { createPredictor, FEATURE_COUNT, setAge, terrainFeatures } from './model.mjs';
import { shade, sheet } from './png.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const rd=n=>{const b=readFileSync(`${B}/data/${n}.f32`);return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));};
const grid=createGrid(161,32,-50);const pred=createPredictor(JSON.parse(readFileSync('/Users/okkokauhanen/work/sphere/spherecraft/neural_terrain_lab/model-v3.json')));
// Grid-scale ringing: RMS of the Nyquist component (alternating +-), from second differences minus their smooth part
const ring=h=>{let s=0,k=0;for(let y=20;y<141;y++)for(let x=20;x<141;x++){const i=y*161+x;if(h[i]<=-50)continue;for(const st of [1,161]){const a=h[i-2*st],b=h[i-st],c=h[i],d=h[i+st],e=h[i+2*st];const q=(a-4*b+6*c-4*d+e)/16;s+=q*q;k++;}}return Math.sqrt(s/k);};
// relief per band: RMS of difference of box blurs
const blur=(h,r)=>{let o=Float64Array.from(h);for(let p=0;p<3;p++){for(const st of [1,161]){const t=new Float64Array(o.length);for(let y=0;y<161;y++)for(let x=0;x<161;x++){let a=0,w=0;for(let k=-r;k<=r;k++){const X=st===1?x+k:x,Y=st===1?y:y+k;if(X<0||Y<0||X>160||Y>160)continue;a+=o[Y*161+X];w++;}t[y*161+x]=a/w;}o=t;}}return o;};
const bands=h=>{const b1=blur(h,1),b3=blur(h,3),b8=blur(h,8);const rms=(a,b)=>{let s=0,k=0;for(let y=24;y<137;y++)for(let x=24;x<137;x++){const i=y*161+x;if(h[i]<=-50)continue;s+=(a[i]-b[i])**2;k++;}return Math.sqrt(s/k);};return [rms(h,b1),rms(b1,b3),rms(b3,b8)];};
const V={proto:(p,f)=>p,rune:(p,f,r)=>r,teacher:(p,f)=>evolve(grid,p,{initialFlow:f}).height,
 'teacher K=0':(p,f)=>evolve(grid,p,{initialFlow:f,K:0}).height,'teacher D=0':(p,f)=>evolve(grid,p,{initialFlow:f,D:0}).height,
 'teacher no deposition':(p,f)=>evolve(grid,p,{initialFlow:f,DEP:0}).height,'teacher D=0 no dep':(p,f)=>evolve(grid,p,{initialFlow:f,D:0,DEP:0}).height,
 student:(p,f)=>{const ft=terrainFeatures(grid,p,f);setAge(ft,1.6);const o=new Float32Array(2);return Float32Array.from(p,(h,c)=>{pred(ft,c*FEATURE_COUNT,o,0);return h+o[0];});}};
const acc={};const tiles=[];
for(let i=0;i<8;i++){const p=rd(`holdout-${i}`),r=rd(`holdout-${i}-runevision`);const f=drainage(grid,p,undefined,true);
 for(const [k,fn] of Object.entries(V)){const h=fn(p,f,r);const b=bands(h);(acc[k]??=[]).push([ring(h),...b]);
  if(i===1&&k!=='rune'){const w=waterFeatures(grid,h,drainage(grid,h));tiles.push(shade(h,161,32,{x0:16,x1:145,px:3}));}}}
console.log('mean of 8 sites: grid ringing RMS m | relief RMS m in bands <~130m, ~130-350m, ~350-900m');
for(const [k,a] of Object.entries(acc)){const m=[0,1,2,3].map(j=>a.reduce((s,x)=>s+x[j],0)/8);console.log(k.padEnd(24),m.map(x=>x.toFixed(3).padStart(8)).join(''));}
sheet(`${B}/shots/ablate-site1.png`,tiles,4);
// step-size / resolution consistency of the teacher
const mae=(a,b)=>{let s=0,k=0;for(let y=16;y<145;y++)for(let x=16;x<145;x++){s+=Math.abs(a[y*161+x]-b[y*161+x]);k++;}return s/k;};
let out=[];for(const i of [0,1,2,6]){const p=rd(`holdout-${i}`);const f=drainage(grid,p,undefined,true);const a=evolve(grid,p,{initialFlow:f});const aw=waterFeatures(grid,a.height,a.flow);const row=[];
 for(const st of [160,640]){const b=evolve(grid,p,{initialFlow:f,steps:st});const s=compareTerrain(grid,16,a.height,b.height,aw,waterFeatures(grid,b.height,b.flow));row.push([st,s.mae.toFixed(1),s.riverF1?.toFixed(2),s.lakeIoU?.toFixed(2)].join(' '));}out.push(`site ${i}: `+row.join(' | '));}
console.log('80 steps vs N steps (mae riverF1 lakeIoU)\n'+out.join('\n'));
// diffusion clamp: effective D
for(const [sp,st] of [[32,80],[32,160],[16,80],[16,320]]){const dt=1.6/st;const raw=11000*dt/(sp*sp);console.log(`spacing ${sp} m, ${st} steps: requested diffusivity number ${raw.toFixed(3)} -> clamped ${Math.min(raw,0.2).toFixed(3)} (effective D ${(Math.min(raw,0.2)*sp*sp/dt).toFixed(0)} m2/Myr)`);}
