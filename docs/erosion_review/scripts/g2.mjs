import { readFileSync, writeFileSync } from 'node:fs';
import { lem } from './lem2.mjs'; import { faceUVToDir, dirToCell } from '/Users/okkokauhanen/work/sphere/spherecraft/core/world/hydrology/waterGraph.js';
import { shade, sheet, png } from './png.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const N=+process.argv[2],steps=+process.argv[3],R=131072,sea=-50,count=6*N*N;
const b=readFileSync(`${B}/global-${N}.f32`);const proto=new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));
let t=Date.now();
const DXY=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
const nb=new Int32Array(count*8).fill(-1),dist=new Float32Array(count*8),area=new Float32Array(count),dir=new Float32Array(count*3);
for(let f=0;f<6;f++)for(let j=0;j<N;j++)for(let i=0;i<N;i++){const c=f*N*N+j*N+i;const d=faceUVToDir(f,(i+.5)/N,(j+.5)/N);dir.set(d,c*3);const x=(i+.5)/N*2-1,y=(j+.5)/N*2-1;area[c]=(2/N)**2*Math.pow(1+x*x+y*y,-1.5)*R*R;}
for(let f=0;f<6;f++)for(let j=0;j<N;j++)for(let i=0;i<N;i++){const c=f*N*N+j*N+i;for(let k=0;k<8;k++){const I=i+DXY[k][0],J=j+DXY[k][1];const n=I>=0&&J>=0&&I<N&&J<N?f*N*N+J*N+I:dirToCell(faceUVToDir(f,(I+.5)/N,(J+.5)/N),N);if(n===c)continue;nb[c*8+k]=n;const q=Math.hypot(dir[c*3]-dir[n*3],dir[c*3+1]-dir[n*3+1],dir[c*3+2]-dir[n*3+2])*R;dist[c*8+k]=Math.max(q,50);}}
console.log('graph',((Date.now()-t)/1000).toFixed(1)+'s');
const base=new Uint8Array(count);let land=0,sub=0;for(let i=0;i<count;i++){base[i]=proto[i]<=sea?1:0;if(!base[i])land+=area[i];}
console.log('planet area',(4*Math.PI*R*R/1e6).toFixed(0),'km2; land',(land/1e6).toFixed(0),'km2; max height',proto.reduce((a,b)=>Math.max(a,b),-1e9).toFixed(0),'m; cells',count);
const basins=(Q,rec)=>{const o=[];for(let i=0;i<count;i++)if(base[i]&&Q[i]>area[i]*2)o.push(Q[i]/1e6);o.sort((a,b)=>b-a);return o;};
const K=1e-6,D=0.012;
t=Date.now();const p0=lem({count,nb,dist,area,base,h:Float32Array.from(proto),U:new Float32Array(count),K:0,D:0,steps:1,dt:1});
console.log('one flood+route',((Date.now()-t)/1000).toFixed(1)+'s; proto basins km2 top:',basins(p0.Q).slice(0,8).map(x=>x.toFixed(0)).join(' '));
let filled=0;for(let i=0;i<count;i++)if(!base[i]&&p0.fill[i]-proto[i]>2)filled+=area[i];console.log('proto land inside closed depressions (>2 m):',(100*filled/land).toFixed(0)+'%');
const U=Float32Array.from(proto,z=>1.2e-4*Math.min(2.2,Math.max(0,(z-sea)/700)));
t=Date.now();const r=lem({count,nb,dist,area,base,h:Float32Array.from(proto),U,K,D,steps,dt:2.5e4,jitter:.8,diffSub:1});
const sec=(Date.now()-t)/1000;console.log(steps+' steps',sec.toFixed(0)+'s =',(sec/steps).toFixed(2)+'s/step; basins km2 top:',basins(r.Q).slice(0,8).map(x=>x.toFixed(0)).join(' '));
let f2=0;for(let i=0;i<count;i++)if(!base[i]&&r.fill[i]-r.h[i]>2)f2+=area[i];console.log('evolved land inside closed depressions:',(100*f2/land).toFixed(0)+'%');
// how much upstream area does a 5 km window miss? distribution of catchment at cells with A>1 km2
const th=[10,26,100,500,1000,2000];const tot=th.map(x=>{let n=0;for(let i=0;i<count;i++)if(!base[i]&&r.Q[i]/1e6>=x)n++;return `${x} km2: ${n}`;});console.log('land cells draining more than',tot.join(', '));
// river length by size, km
for(const x of [26,200,1000]){let L=0;for(let i=0;i<count;i++)if(!base[i]&&r.Q[i]/1e6>=x&&r.rec[i]>=0){for(let k=0;k<8;k++)if(nb[i*8+k]===r.rec[i]){L+=dist[i*8+k];break;}}console.log(`total river length with catchment > ${x} km2: ${(L/1000).toFixed(0)} km`);}
const tiles=[];for(const f of [0,1,2,3,4,5]){const h=r.h.subarray(f*N*N,(f+1)*N*N),q=r.Q.subarray(f*N*N,(f+1)*N*N);const river=new Uint8Array(N*N),level=new Float32Array(N*N).fill(NaN);for(let i=0;i<N*N;i++){if(proto[f*N*N+i]<=sea)level[i]=sea;else if(q[i]/1e6>40)river[i]=1;}
 tiles.push(shade(Float32Array.from(h),N,2*R/N,{river,level,px:1,exag:4}));}
sheet(`${B}/shots/global-${N}.png`,tiles,3);
