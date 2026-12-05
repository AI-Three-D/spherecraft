import { readFileSync, writeFileSync } from 'node:fs';
import { createGrid, drainage, evolve, waterFeatures } from './landscape.mjs';
import { compareTerrain } from './metrics.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const sea=-50; const rd=p=>{const b=readFileSync(p);return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));};
const crop=(a,n,cx,cy,m)=>{const o=new Float32Array(m*m),x0=cx-(m-1)/2,y0=cy-(m-1)/2;for(let y=0;y<m;y++)for(let x=0;x<m;x++)o[y*m+x]=a[(y0+y)*n+x0+x];return o;};
const cropAny=(a,n,cx,cy,m,T)=>{const o=new T(m*m),x0=cx-(m-1)/2,y0=cy-(m-1)/2;for(let y=0;y<m;y++)for(let x=0;x<m;x++)o[y*m+x]=a[(y0+y)*n+x0+x];return o;};
const n=641,c=320; const G=createGrid(161,32,sea);
const rows={};
const add=(k,s)=>(rows[k]??=[]).push(s);
let t0=Date.now();
for(let i=0;i<8;i++){
  const big=rd(`${B}/big/${i}/custom-0.f32`);
  const run=(cx,cy,m)=>{const g=createGrid(m,32,sea);const h=crop(big,n,cx,cy,m);const r=evolve(g,h,{});const w=waterFeatures(g,r.height,r.flow);
     // return the 161 window centred on c,c
     const ox=c-cx+(m-1)/2, oy=c-cy+(m-1)/2;
     return {height:cropAny(r.height,m,ox,oy,161,Float32Array),river:cropAny(w.river,m,ox,oy,161,Uint8Array),level:cropAny(w.level,m,ox,oy,161,Float32Array),maxQ:r.flow.discharge.reduce((a,b)=>Math.max(a,b),0)};};
  const ref=run(c,c,161);            // lab teacher: 5 km
  const p10=run(c,c,321), p20=run(c,c,641);
  const sh=[[20,0],[0,20],[-20,-20]].map(([x,y])=>{ // same place, window shifted by 640 m; compare on the overlap
     const m=161+40; return null;});
  const sc=(a,b)=>compareTerrain(G,16,a.height,b.height,a,b);
  add('proto vs 5km teacher',sc(ref,(()=>{const h=crop(big,n,c,c,161);const f=drainage(G,h);return{height:h,...waterFeatures(G,h,f)};})()));
  add('10km teacher vs 5km teacher',sc(ref,p10));
  add('20km teacher vs 5km teacher',sc(ref,p20));
  add('20km teacher vs 10km teacher',sc(p10,p20));
  // two 5 km windows 1.28 km apart, scored on their shared interior (both halos excluded)
  { const m=161,off=40; const A=ref; const g=createGrid(m,32,sea); const hb=crop(big,n,c+off,c,m); const r=evolve(g,hb,{}); const w=waterFeatures(g,r.height,r.flow);
    // shared interior in A: x from off+16..160-16 ; build arrays in A frame
    const H=new Float32Array(A.height),R=new Uint8Array(A.river),L=new Float32Array(A.level);
    for(let y=0;y<m;y++)for(let x=off;x<m;x++){H[y*m+x]=r.height[y*m+x-off];R[y*m+x]=w.river[y*m+x-off];L[y*m+x]=w.level[y*m+x-off];}
    // score only x>=off+16
    let abs=0,k=0,sa=0; let rr=0,hit=0,rb=0,hb2=0; const near=(M,x,y)=>{for(let v=-2;v<=2;v++)for(let u=-2;u<=2;u++)if(u*u+v*v<=4&&M[(y+v)*m+x+u])return true;return false;};
    for(let y=16;y<m-16;y++)for(let x=off+16;x<m-16;x++){const q=y*m+x;if(A.height[q]<=sea&&H[q]<=sea)continue;abs+=Math.abs(A.height[q]-H[q]);k++;
      if(A.river[q]){rr++;if(near(R,x,y))hit++;} if(R[q]){rb++;if(near(A.river,x,y))hb2++;}}
    const rec=rr?hit/rr:0,prec=rb?hb2/rb:0; add('5km window shifted 1.28km vs 5km',{mae:abs/k,riverF1:rr+rb?(rec+prec?2*rec*prec/(rec+prec):0):null,lakeIoU:null,slopeError:null}); }
  // edge rim: mean change in the outer halo vs centre
  console.error(i,((Date.now()-t0)/1000).toFixed(0)+'s');
  add('max discharge km2',{mae:ref.maxQ,riverF1:p10.maxQ,lakeIoU:p20.maxQ,slopeError:0});
}
const mean=(a,k)=>{const v=a.map(r=>r[k]).filter(x=>x!=null);return v.length?v.reduce((s,x)=>s+x,0)/v.length:NaN;};
for(const [k,a] of Object.entries(rows)) console.log(k.padEnd(36),'mae',mean(a,'mae').toFixed(1).padStart(6),'slope',mean(a,'slopeError').toFixed(3),'riverF1',mean(a,'riverF1').toFixed(2),'lakeIoU',mean(a,'lakeIoU').toFixed(2));
