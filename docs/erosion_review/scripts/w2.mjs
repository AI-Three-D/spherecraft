// Can a small window get a place-determined answer if a coarse solve supplies edge heights and inflow?
import { readFileSync } from 'node:fs';
import { MinHeap } from '/Users/okkokauhanen/work/sphere/spherecraft/core/world/hydrology/waterGraph.js';
import { createGrid } from './landscape.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const SEA=-50,K=1e-6,D=0.012,DT=1e4,STEPS=160;
// jitter from world position + step, so every window sees the same noise
const hash=(x,y,d,s)=>{let h=(x*374761393+y*668265263+d*2147483647+s*1274126177)|0;h=Math.imul(h^(h>>>13),1274126177);return((h^(h>>>16))>>>0)/4294967296-0.5;};
export function solve({n,sp,ox,oy,unit,proto,U,edgeH,inflow,record,edgeFill}){ // ox,oy: world index of cell 0 in 32 m units; unit: cells of 32 m per cell
  const g=createGrid(n,sp,SEA),count=n*n,nb=g.neighbors;const h=Float32Array.from(proto),base=new Uint8Array(count);for(let i=0;i<count;i++)base[i]=g.edge[i]||proto[i]<=SEA?1:0;
  const DS=[1,1,1,1,Math.SQRT2,Math.SQRT2,Math.SQRT2,Math.SQRT2].map(x=>x*sp);
  const heap=new MinHeap(count),order=new Int32Array(count),rec=new Int32Array(count),rd=new Float32Array(count),vis=new Uint8Array(count),fill=new Float32Array(count),Q=new Float32Array(count),tmp=new Float32Array(count);
  const sub=Math.max(1,Math.ceil(D*DT/(sp*sp)/0.12));
  for(let s=0;s<STEPS;s++){
    for(let i=0;i<count;i++)if(!base[i])h[i]+=U[i]*DT;
    if(edgeH)edgeH(s,h,g.edge);
    for(let q=0;q<sub;q++){const f=D*DT/sub/(sp*sp);for(let i=0;i<count;i++){if(base[i]){tmp[i]=h[i];continue;}let a=0;for(let d=0;d<4;d++)a+=h[nb[i*8+d]]-h[i];tmp[i]=h[i]+f*a;}h.set(tmp);}
    vis.fill(0);rec.fill(-1);let c=0;for(let i=0;i<count;i++)if(base[i]){vis[i]=1;fill[i]=edgeFill?edgeFill(s,i,h[i]):h[i];heap.push(fill[i],i);}
    while(heap.size){const i=heap.pop();order[c++]=i;for(let d=0;d<8;d++){const j=nb[i*8+d];if(j<0||vis[j])continue;vis[j]=1;fill[j]=Math.max(h[j],fill[i]+1e-5*DS[d]);rec[j]=i;rd[j]=DS[d];heap.push(fill[j],j);}}
    for(let i=0;i<count;i++){if(base[i])continue;const X=ox+(i%n)*unit,Y=oy+((i/n)|0)*unit;let best=0;for(let d=0;d<8;d++){const j=nb[i*8+d];if(j<0)continue;let v=(fill[i]-fill[j])/DS[d];if(v<=0)continue;v*=1+0.8*hash(X,Y,d,s);if(v>best){best=v;rec[i]=j;rd[i]=DS[d];}}}
    Q.fill(sp*sp);if(inflow)inflow(s,Q,h);
    for(let k=c-1;k>=0;k--){const i=order[k];if(rec[i]>=0)Q[rec[i]]+=Q[i];}
    for(let k=0;k<c;k++){const i=order[k],r=rec[i];if(r<0||base[i])continue;const F=K*DT*Math.sqrt(Q[i])/rd[i];if(h[i]>h[r])h[i]=(h[i]+F*h[r])/(1+F);}
    record?.(s,h,Q,rec,fill);
  }
  return {h,Q,rec};
}
const N=641,M=161,OFF=240;
const boxS=(proto,r,n)=>{let o=Float32Array.from(proto);for(let p=0;p<3;p++)for(const st of [1,n]){const t=new Float32Array(o.length);for(let a=0;a<n;a++){let s=0,w=0;const at=k=>st===1?a*n+k:k*n+a;for(let k=0;k<r;k++){s+=o[at(k)];w++;}for(let k=0;k<n;k++){if(k+r<n){s+=o[at(k+r)];w++;}if(k-r-1>=0){s-=o[at(k-r-1)];w--;}t[at(k)]=s/w;}}o=t;}return o;};
const crop=(a,T=Float32Array,o=OFF,m=M)=>{const r=new T(m*m);for(let y=0;y<m;y++)for(let x=0;x<m;x++)r[y*m+x]=a[(y+o)*N+x+o];return r;};
const score=(A,Bq)=>{let s=0,k=0,rr=0,rh=0,pp=0,ph=0;const near=(q,x,y)=>{for(let v=-2;v<=2;v++)for(let u=-2;u<=2;u++)if(u*u+v*v<=4&&q[(y+v)*M+x+u]>=1e6)return true;return false;};
  for(let y=16;y<M-16;y++)for(let x=16;x<M-16;x++){const i=y*M+x;if(A.h[i]<=SEA&&Bq.h[i]<=SEA)continue;s+=Math.abs(A.h[i]-Bq.h[i]);k++;if(A.Q[i]>=1e6){rr++;if(near(Bq.Q,x,y))rh++;}if(Bq.Q[i]>=1e6){pp++;if(near(A.Q,x,y))ph++;}}
  const R=rr?rh/rr:0,P=pp?ph/pp:0;return {mae:s/k,f1:rr+pp?(R+P?2*R*P/(R+P):0):null};};
const acc={};const add=(k,s)=>(acc[k]??=[]).push(s);let maxT=[],maxF=[];
for(let site=0;site<8;site++){
  const b=readFileSync(`${B}/big/${site}/custom-0.f32`);const P=new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));const sm=boxS(P,24,N);const Uf=Float32Array.from(sm,z=>1.2e-4*Math.min(2.2,Math.max(0,(z-SEA)/700)));
  const T=solve({n:N,sp:32,ox:0,oy:0,unit:1,proto:P,U:Uf});const truth={h:crop(T.h),Q:crop(T.Q)};

  const runWin=(m,parent)=>{const o=(N-m)/2,w=crop(P,Float32Array,o,m),wu=crop(Uf,Float32Array,o,m);let opt={};
    if(parent){const {st,n,pc,hs,qs,rs,fs}=parent;
      const lerpC=(a,x,y)=>{const fx=x/st,fy=y/st,i=Math.min(n-2,Math.floor(fx)),j=Math.min(n-2,Math.floor(fy)),u=fx-i,v=fy-j;return (a[j*n+i]*(1-u)+a[j*n+i+1]*u)*(1-v)+(a[(j+1)*n+i]*(1-u)+a[(j+1)*n+i+1]*u)*v;};
      const edge=[];for(let i=0;i<m*m;i++){const x=i%m,y=(i/m)|0;if(x===0||y===0||x===m-1||y===m-1)edge.push(i);}
      opt.edgeH=(s,h)=>{for(const i of edge){if(w[i]<=SEA)continue;const X=i%m+o,Y=((i/m)|0)+o;h[i]=w[i]+lerpC(hs[s],X,Y)-lerpC(pc,X,Y);}};
      if(parent.water)opt.edgeFill=(s,i,hh)=>{const x=i%m,y=(i/m)|0;if(!(x===0||y===0||x===m-1||y===m-1)||w[i]<=SEA)return hh;const X=x+o,Y=y+o;const f=lerpC(fs[s],X,Y),d=f-lerpC(hs[s],X,Y);return d>1?Math.max(hh,f):hh;};
      const inWin=c=>{const X=(c%n)*st-o,Y=((c/n)|0)*st-o;return X>0&&Y>0&&X<m-1&&Y<m-1;};
      opt.inflow=(s,Q,h)=>{const q=qs[s],r=rs[s];for(let c=0;c<n*n;c++){if(r[c]<0||inWin(c)||!inWin(r[c]))continue;const X=((c%n)+(r[c]%n))/2*st-o,Y=(((c/n)|0)+((r[c]/n)|0))/2*st-o;let best=-1,bh=1e9;for(let v=-st;v<=st;v++)for(let u=-st;u<=st;u++){const x=Math.round(Math.max(1,Math.min(m-2,X))+u),y=Math.round(Math.max(1,Math.min(m-2,Y))+v);if(x<1||y<1||x>m-2||y>m-2||(x>2&&y>2&&x<m-3&&y<m-3))continue;const i=y*m+x;if(h[i]<bh){bh=h[i];best=i;}}if(best>=0)Q[best]+=q[c];}};}
    const r=solve({n:m,sp:32,ox:o,oy:o,unit:1,proto:w,U:wu,...opt});const c=a=>{const z=new Float32Array(M*M),k=OFF-o;for(let y=0;y<M;y++)for(let x=0;x<M;x++)z[y*M+x]=a[(y+k)*m+x+k];return z;};return {h:c(r.h),Q:c(r.Q)};};
  const parents={};for(const st of [4,16]){const n=(N-1)/st+1;const pc=new Float32Array(n*n),uc=new Float32Array(n*n);for(let y=0;y<n;y++)for(let x=0;x<n;x++){let s=0,q=0;for(let v=-st/2;v<=st/2;v++)for(let u=-st/2;u<=st/2;u++){const X=x*st+u,Y=y*st+v;if(X<0||Y<0||X>=N||Y>=N)continue;s+=P[Y*N+X];q++;}pc[y*n+x]=s/q;uc[y*n+x]=Uf[y*st*N+x*st];}
    const hs=[],qs=[],rs=[],fs=[];solve({n,sp:32*st,ox:0,oy:0,unit:st,proto:pc,U:uc,record:(s,h,Q,rec,f)=>{hs.push(h.slice());qs.push(Q.slice());rs.push(rec.slice());fs.push(f.slice());}});parents[st]={st,n,pc,hs,qs,rs,fs};}
  const mx=r=>r.Q.reduce((a,x)=>Math.max(a,x),0)/1e6;
  for(const m of [161,225,321]){const halo=((m-129)/2*32/1000).toFixed(1);
    const one=(k,p)=>{const r=runWin(m,p);const s=score(truth,r);s.q=mx(r)/mx(truth);add(`halo ${halo} km, ${k}`,s);};
    one('alone',null);one('128 m parent, bed outlet',{...parents[4],water:false});one('128 m parent, water outlet',{...parents[4],water:true});one('512 m parent, water outlet',{...parents[16],water:true});}
  console.error('site',site);
}
const mean=(a,k)=>{const v=a.map(r=>r[k]).filter(x=>x!=null);return v.length?v.reduce((s,x)=>s+x,0)/v.length:NaN;};
for(const [k,a] of Object.entries(acc))console.log(k.padEnd(40),'mae',mean(a,'mae').toFixed(1).padStart(5),'riverF1',mean(a,'f1').toFixed(2),'catchment/truth',mean(a,'q').toFixed(2),'| mae per site',a.map(x=>x.mae.toFixed(0)).join(' '));
