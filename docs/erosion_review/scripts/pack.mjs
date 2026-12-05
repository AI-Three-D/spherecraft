// How many bytes does a river network cost? Encode rivers as chain codes (direction per step + bed-height drop) and brotli it.
import { readFileSync } from 'node:fs'; import zlib from 'node:zlib';
import { lem } from './lem2.mjs'; import { faceUVToDir, dirToCell } from '/Users/okkokauhanen/work/sphere/spherecraft/core/world/hydrology/waterGraph.js';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const N=+process.argv[2],R=131072,sea=-50,count=6*N*N;
const b=readFileSync(`${B}/global-${N}.f32`);const proto=new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));
const DXY=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
const nb=new Int32Array(count*8).fill(-1),dist=new Float32Array(count*8),area=new Float32Array(count),dir=new Float32Array(count*3);
for(let f=0;f<6;f++)for(let j=0;j<N;j++)for(let i=0;i<N;i++){const c=f*N*N+j*N+i;dir.set(faceUVToDir(f,(i+.5)/N,(j+.5)/N),c*3);const x=(i+.5)/N*2-1,y=(j+.5)/N*2-1;area[c]=(2/N)**2*Math.pow(1+x*x+y*y,-1.5)*R*R;}
for(let f=0;f<6;f++)for(let j=0;j<N;j++)for(let i=0;i<N;i++){const c=f*N*N+j*N+i;for(let k=0;k<8;k++){const I=i+DXY[k][0],J=j+DXY[k][1];const n=I>=0&&J>=0&&I<N&&J<N?f*N*N+J*N+I:dirToCell(faceUVToDir(f,(I+.5)/N,(J+.5)/N),N);if(n===c)continue;nb[c*8+k]=n;dist[c*8+k]=Math.max(50,Math.hypot(dir[c*3]-dir[n*3],dir[c*3+1]-dir[n*3+1],dir[c*3+2]-dir[n*3+2])*R);}}
const base=new Uint8Array(count);for(let i=0;i<count;i++)base[i]=proto[i]<=sea?1:0;
const U=Float32Array.from(proto,z=>1.2e-4*Math.min(2.2,Math.max(0,(z-sea)/700)));
const r=lem({count,nb,dist,area,base,h:Float32Array.from(proto),U,K:1e-6,D:0.012,steps:+process.argv[3],dt:2.5e4,jitter:.8,diffSub:1});
const cellKm=Math.sqrt(4*Math.PI*R*R/count)/1000;
for(const thr of [26,100,1000]){
  const riv=new Uint8Array(count);for(let i=0;i<count;i++)riv[i]=!base[i]&&r.Q[i]>=thr*1e6?1:0;
  const donors=new Uint8Array(count);for(let i=0;i<count;i++)if(riv[i]&&r.rec[i]>=0&&riv[r.rec[i]])donors[r.rec[i]]=1;
  const seen=new Uint8Array(count);const out=[];const v=x=>{x=x>>>0;while(x>127){out.push((x&127)|128);x>>>=7;}out.push(x);};const zz=x=>(x<<1)^(x>>31);
  // sources sorted by cell id, delta-coded; then direction codes and quantized bed drops (0.5 m) until joining an earlier river or the sea
  let last=0,nodes=0,km=0;const dirs=[],drops=[],heads=[],ends=[];
  for(let s=0;s<count;s++){if(!riv[s]||donors[s])continue;heads.push(s-last);last=s;let i=s,prev=r.fill[s];
    while(true){seen[i]=1;nodes++;const j=r.rec[i];if(j<0||!riv[j]){dirs.push(8);break;}let k=0;for(;k<8;k++)if(nb[i*8+k]===j)break;dirs.push(k);km+=dist[i*8+k]/1000;
      const z=Math.round((prev-r.fill[j])*2);drops.push(z);prev-=z/2;if(seen[j]){dirs.push(9);break;}i=j;}
    ends.push(Math.round(Math.log2(r.Q[i]/1e6)*16));}
  for(const x of heads)v(x);for(const x of ends)v(x);for(const x of dirs)out.push(x);for(const x of drops)v(zz(x));
  const raw=Buffer.from(out);const br=zlib.brotliCompressSync(raw,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:11,[zlib.constants.BROTLI_PARAM_LGWIN]:24}});
  const perKm=br.length/km;
  console.log(`catchment > ${thr} km2: ${km.toFixed(0)} km of river, ${nodes} nodes (${(km*1000/nodes).toFixed(0)} m apart), ${(br.length/1024).toFixed(0)} KB brotli = ${perKm.toFixed(2)} B/km`
   +` | same density at R=500 km: ${(perKm*km*14.55/1e6).toFixed(1)} MB, R=1000 km: ${(perKm*km*58.2/1e6).toFixed(1)} MB`);}
console.log('cell size',cellKm.toFixed(3),'km');
