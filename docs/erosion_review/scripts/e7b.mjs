import { readFileSync } from 'node:fs';
import { lem } from './lem2.mjs'; import { createGrid, evolve, drainage, waterFeatures } from './landscape.mjs'; import { shade, sheet } from './png.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const site=+process.argv[2];const n=641,sp=32,sea=-50;
const b=readFileSync(`${B}/big/${site}/custom-0.f32`);const proto=new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));
const g=createGrid(n,sp,sea);const dist=new Float32Array(g.count*8);for(let i=0;i<g.count;i++)for(let d=0;d<8;d++)dist[i*8+d]=sp*(d<4?1:Math.SQRT2);
const area=new Float32Array(g.count).fill(sp*sp);
const base=new Uint8Array(g.count);for(let i=0;i<g.count;i++)base[i]=g.edge[i]||proto[i]<=sea?1:0;
const blur=(h,r)=>{let o=Float32Array.from(h);for(let p=0;p<3;p++)for(const st of [1,n]){const t=new Float32Array(o.length);for(let a=0;a<n;a++){let s=0,w=0;const at=k=>st===1?a*n+k:k*n+a;for(let k=0;k<r;k++){s+=o[at(k)];w++;}for(let k=0;k<n;k++){if(k+r<n){s+=o[at(k+r)];w++;}if(k-r-1>=0){s-=o[at(k-r-1)];w--;}t[at(k)]=s/w;}}o=t;}return o;};
const K=1e-6,D=0.012,dt=1e4,steps=160;
const smooth=blur(proto,24);
// uplift that balances incision on the authored landform: high ground keeps rising, lowland does not
const U=Float32Array.from(smooth,z=>1.2e-4*Math.min(2.2,Math.max(0,(z-sea)/700)));
const t0=Date.now();const codex=evolve(g,proto,{});const t1=Date.now();
const r=lem({count:g.count,nb:g.neighbors,dist,area,base,h:Float32Array.from(proto),U,K,D,steps,dt,jitter:0.8,diffSub:2});const t2=Date.now();
console.log('site',site,'codex teacher',((t1-t0)/1000).toFixed(0)+'s','textbook LEM',((t2-t1)/1000).toFixed(0)+'s');
const river=h=>{const f=drainage(g,h);const w=waterFeatures(g,h,f);const R=new Uint8Array(g.count);for(let i=0;i<g.count;i++)R[i]=w.river[i]&&f.discharge[i]>1.5?1:0;return {river:R,level:w.level};};
const o={x0:120,x1:521,px:2};
sheet(`${B}/shots/lemB-site${site}.png`,[shade(proto,n,sp,{...o,...river(proto)}),shade(codex.height,n,sp,{...o,...river(codex.height)}),shade(r.h,n,sp,{...o,...river(r.h)})],3);
