import { readFileSync } from 'node:fs';
import { createGrid, drainage, evolve } from './landscape.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const rd=n=>{const b=readFileSync(`${B}/data/${n}.f32`);return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));};
const grid=createGrid(161,32,-50);
const ring=h=>{let s=0,k=0,mx=0;for(let y=20;y<141;y++)for(let x=20;x<141;x++){const i=y*161+x;if(h[i]<=-50)continue;for(const st of [1,161]){const q=(h[i-2*st]-4*h[i-st]+6*h[i]-4*h[i+st]+h[i+2*st])/16;s+=q*q;k++;mx=Math.max(mx,Math.abs(q));}}return [Math.sqrt(s/k),mx];};
for(const [name,opt] of [['full, 80 steps (shipped)',{}],['K=0, 80 steps',{K:0}],['K=0, 160',{K:0,steps:160}],['K=0, 320',{K:0,steps:320}],['full, 160',{steps:160}],['full, 320',{steps:320}]]){
 let a=0,m=0;for(let i=0;i<8;i++){const p=rd(`holdout-${i}`);const r=ring(evolve(grid,p,{...opt}).height);a+=r[0];m=Math.max(m,r[1]);}
 console.log(name.padEnd(28),'ringing RMS',(a/8).toFixed(3),'m, worst cell',m.toFixed(1),'m');}
let a=0;for(let i=0;i<8;i++)a+=ring(rd(`holdout-${i}`))[0];console.log('proto'.padEnd(28),(a/8).toFixed(3));
