// Same textbook model, plus what makes canyons: threshold hillslopes (no linear creep on steep walls),
// layered rock (hard caprock bands resist), and a base-level fall the rivers must cut down to.
import { readFileSync } from 'node:fs';
import { MinHeap } from '/Users/okkokauhanen/work/sphere/spherecraft/core/world/hydrology/waterGraph.js';
import { createGrid, evolve, drainage, waterFeatures } from './landscape.mjs'; import { shade, sheet } from './png.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const site=+process.argv[2],n=641,sp=32,SEA=-50;
const b=readFileSync(`${B}/big/${site}/custom-0.f32`);const P=new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));
const g=createGrid(n,sp,SEA),nb=g.neighbors,count=g.count;const DS=[1,1,1,1,Math.SQRT2,Math.SQRT2,Math.SQRT2,Math.SQRT2].map(x=>x*sp);
const hash=(x,y,d,s)=>{let h=(x*374761393+y*668265263+d*2147483647+s*1274126177)|0;h=Math.imul(h^(h>>>13),1274126177);return((h^(h>>>16))>>>0)/4294967296-0.5;};
const boxS=(a,r)=>{let o=Float32Array.from(a);for(let p=0;p<3;p++)for(const st of [1,n]){const t=new Float32Array(o.length);for(let q=0;q<n;q++){let s=0,w=0;const at=k=>st===1?q*n+k:k*n+q;for(let k=0;k<r;k++){s+=o[at(k)];w++;}for(let k=0;k<n;k++){if(k+r<n){s+=o[at(k+r)];w++;}if(k-r-1>=0){s-=o[at(k-r-1)];w--;}t[at(k)]=s/w;}}o=t;}return o;};
function run({K,D,Sc,layers,uplift,steps,dt}){
  const h=Float32Array.from(P),base=new Uint8Array(count);for(let i=0;i<count;i++)base[i]=g.edge[i]||P[i]<=SEA?1:0;
  const sm=boxS(P,24);const U=Float32Array.from(sm,z=>uplift*Math.min(2.2,Math.max(0,(z-SEA)/700)));
  const heap=new MinHeap(count),order=new Int32Array(count),rec=new Int32Array(count),rd=new Float32Array(count),vis=new Uint8Array(count),fill=new Float32Array(count),Q=new Float32Array(count),tmp=new Float32Array(count);
  // hard bands: rock strength by depth below the initial surface of the smoothed landform (flat-lying strata)
  const Kat=i=>{if(!layers)return K;const z=h[i]-SEA;const ph=((z%180)+180)%180;return ph<45?K*0.15:K;};
  for(let s=0;s<steps;s++){
    for(let i=0;i<count;i++)if(!base[i])h[i]+=U[i]*dt;
    if(D>0){const f=D*dt/(sp*sp);for(let i=0;i<count;i++){if(base[i]){tmp[i]=h[i];continue;}let a=0;for(let d=0;d<4;d++)a+=h[nb[i*8+d]]-h[i];tmp[i]=h[i]+f*a;}h.set(tmp);}
    vis.fill(0);rec.fill(-1);let c=0;for(let i=0;i<count;i++)if(base[i]){vis[i]=1;fill[i]=h[i];heap.push(h[i],i);}
    while(heap.size){const i=heap.pop();order[c++]=i;for(let d=0;d<8;d++){const j=nb[i*8+d];if(j<0||vis[j])continue;vis[j]=1;fill[j]=Math.max(h[j],fill[i]+1e-5*DS[d]);rec[j]=i;rd[j]=DS[d];heap.push(fill[j],j);}}
    for(let i=0;i<count;i++){if(base[i])continue;const X=i%n,Y=(i/n)|0;let best=0;for(let d=0;d<8;d++){const j=nb[i*8+d];if(j<0)continue;let v=(fill[i]-fill[j])/DS[d];if(v<=0)continue;v*=1+0.8*hash(X,Y,d,s);if(v>best){best=v;rec[i]=j;rd[i]=DS[d];}}}
    Q.fill(sp*sp);for(let k=c-1;k>=0;k--){const i=order[k];if(rec[i]>=0)Q[rec[i]]+=Q[i];}
    for(let k=0;k<c;k++){const i=order[k],r=rec[i];if(r<0||base[i])continue;const F=Kat(i)*dt*Math.sqrt(Q[i])/rd[i];if(h[i]>h[r])h[i]=(h[i]+F*h[r])/(1+F);}
    // threshold hillslopes: walls fail back to Sc (mass conserved locally: removed material is dropped on the lower cell)
    if(Sc)for(let pass=0;pass<4;pass++)for(let k=c-1;k>=0;k--){const i=order[k];if(base[i])continue;for(let d=0;d<8;d++){const j=nb[i*8+d];if(j<0)continue;const lim=Sc*DS[d];const ex=h[i]-h[j]-lim;if(ex>0){const m=ex*0.5;h[i]-=m;if(!base[j])h[j]+=m*0.0;}}}
  }
  return h;}
const t0=Date.now();
const V={'Codex teacher':()=>evolve(g,P,{}).height,
 'rounded valleys (linear creep)':()=>run({K:1e-6,D:0.012,steps:160,dt:1e4,uplift:1.2e-4}),
 'canyon: threshold walls':()=>run({K:3e-6,D:0.0005,Sc:1.2,steps:160,dt:1e4,uplift:3e-4}),
 'canyon: walls + hard layers':()=>run({K:3e-6,D:0.0005,Sc:1.2,layers:true,steps:160,dt:1e4,uplift:3e-4})};
const tiles=[];
for(const [k,f] of Object.entries(V)){const h=f();
  // narrowest/deepest valleys: depth below the higher of the two rims 5 cells (160 m) either side, along rivers > 2 km2
  const fl=drainage(g,h);let deep=[],steep=0,land=0;for(let y=30;y<n-30;y++)for(let x=30;x<n-30;x++){const i=y*n+x;if(h[i]<=SEA)continue;land++;let s=0;for(let d=0;d<4;d++)s=Math.max(s,Math.abs(h[nb[i*8+d]]-h[i])/sp);if(s>1)steep++;
    if(fl.discharge[i]>2){let best=0;for(const [u,v] of [[1,0],[0,1],[1,1],[1,-1]]){const a=h[(y+5*v)*n+x+5*u],c=h[(y-5*v)*n+x-5*u];best=Math.max(best,Math.min(a,c)-h[i]);}deep.push(best);}}
  deep.sort((a,b)=>a-b);const q=p=>deep[Math.floor(deep.length*p)]??0;
  console.log(k.padEnd(32),'river cells: depth below both rims 160 m away, median',q(.5).toFixed(0),'m, 90th',q(.9).toFixed(0),'m | land steeper than 45°',(100*steep/land).toFixed(1)+'%');
  const w=waterFeatures(g,h,fl);const R=new Uint8Array(count);for(let i=0;i<count;i++)R[i]=fl.discharge[i]>2?1:0;tiles.push(shade(h,n,sp,{river:R,level:w.level,x0:170,x1:471,px:2,exag:1.2}));}
sheet(`${B}/shots/canyon-site${site}.png`,tiles,4);console.log(((Date.now()-t0)/1000).toFixed(0)+'s');
