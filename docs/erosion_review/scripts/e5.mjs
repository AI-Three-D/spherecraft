// Is feature 18 (distance to the lab window's edge) doing work? Evaluate the shipped student as if the same point were far from any edge (feature=1).
import { readFileSync } from 'node:fs';
import { createGrid, drainage, evolve, waterFeatures } from './landscape.mjs';
import { compareTerrain } from './metrics.mjs';
import { createPredictor, FEATURE_COUNT, setAge, terrainFeatures } from './model.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const rd=p=>{const b=readFileSync(p);return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));};
const grid=createGrid(161,32,-50);const pred=createPredictor(JSON.parse(readFileSync('/Users/okkokauhanen/work/sphere/spherecraft/neural_terrain_lab/model-v3.json')));
const crop=(a,n,m)=>{const o=new Float32Array(m*m),x0=(n-m)/2;for(let y=0;y<m;y++)for(let x=0;x<m;x++)o[y*m+x]=a[(y0(n,m)+y)*n+x0+x];return o;};const y0=(n,m)=>(n-m)/2;
const rows=[];
for(let i=0;i<8;i++){const p=rd(`${B}/data/holdout-${i}.f32`);const f=drainage(grid,p,undefined,true);const T=evolve(grid,p,{initialFlow:f});const tw=waterFeatures(grid,T.height,T.flow);
 const ft=terrainFeatures(grid,p,f);setAge(ft,1.6);const o=new Float32Array(2);
 const go=(ff)=>Float32Array.from(p,(h,c)=>{pred(ff,c*FEATURE_COUNT,o,0);return h+o[0];});
 const a=go(ft);const ft2=ft.slice();for(let c=0;c<grid.count;c++)ft2[c*FEATURE_COUNT+18]=1;const b2=go(ft2);
 // student on a 20 km window, central crop: does the student itself depend on the window?
 const big=rd(`${B}/big/${i}/custom-0.f32`);const G=createGrid(641,32,-50);const F=terrainFeatures(G,big,drainage(G,big,undefined,true));setAge(F,1.6);
 const c=new Float32Array(161*161);for(let y=0;y<161;y++)for(let x=0;x<161;x++){const j=(y+240)*641+x+240;pred(F,j*FEATURE_COUNT,o,0);c[y*161+x]=big[j]+o[0];}
 const sc=(h,ref=T.height,rw=tw)=>compareTerrain(grid,16,ref,h,rw,(g=>waterFeatures(grid,h,g))(drainage(grid,h)));
 const aw=waterFeatures(grid,a,drainage(grid,a));
 rows.push({site:i,studentMAE:+sc(a).mae.toFixed(1),noEdgeFeatMAE:+sc(b2).mae.toFixed(1),student20kmVsStudent5km_MAE:+sc(c,a,aw).mae.toFixed(1),riverF1:+(sc(c,a,aw).riverF1??0).toFixed(2)});}
console.table(rows);const m=k=>rows.reduce((s,r)=>s+r[k],0)/8;console.log(m('studentMAE').toFixed(1),m('noEdgeFeatMAE').toFixed(1),m('student20kmVsStudent5km_MAE').toFixed(1),m('riverF1').toFixed(2));
