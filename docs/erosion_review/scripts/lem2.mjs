// Minimal textbook landscape evolution (implicit D8 stream power + stable linear diffusion + uplift), any neighbour graph.
import { MinHeap } from '/Users/okkokauhanen/work/sphere/spherecraft/core/world/hydrology/waterGraph.js';
export function lem({count,nb,dist,area,base,h,U,K,D,steps,dt,diffSub=4,minSlope=1e-5,jitter=0,onStep}){
  const heap=new MinHeap(count),order=new Int32Array(count),rec=new Int32Array(count),rd=new Float32Array(count),vis=new Uint8Array(count),fill=new Float32Array(count),Q=new Float32Array(count),tmp=new Float32Array(count);
  const route=()=>{vis.fill(0);rec.fill(-1);let c=0;for(let i=0;i<count;i++)if(base[i]){vis[i]=1;fill[i]=h[i];heap.push(h[i],i);}
    while(heap.size){const i=heap.pop();order[c++]=i;for(let d=0;d<8;d++){const j=nb[i*8+d];if(j<0||vis[j])continue;vis[j]=1;fill[j]=Math.max(h[j],fill[i]+minSlope*dist[i*8+d]);rec[j]=i;rd[j]=dist[i*8+d];heap.push(fill[j],j);}}
    for(let i=0;i<count;i++){if(base[i])continue;let best=0;for(let d=0;d<8;d++){const j=nb[i*8+d];if(j<0)continue;let s=(fill[i]-fill[j])/dist[i*8+d];if(jitter)s*=1+jitter*(Math.random()-0.5);if(s>best){best=s;rec[i]=j;rd[i]=dist[i*8+d];}}}
    for(let i=0;i<count;i++)Q[i]=area[i]; for(let k=c-1;k>=0;k--){const i=order[k];if(rec[i]>=0)Q[rec[i]]+=Q[i];}return c;};
  for(let s=0;s<steps;s++){
    for(let i=0;i<count;i++)if(!base[i])h[i]+=U[i]*dt;
    for(let q=0;q<diffSub;q++){const f=D*dt/diffSub;for(let i=0;i<count;i++){if(base[i]){tmp[i]=h[i];continue;}let a=0;for(let d=0;d<4;d++){const j=nb[i*8+d];if(j>=0)a+=(h[j]-h[i])/(dist[i*8+d]**2);}tmp[i]=h[i]+f*a;}h.set(tmp);}
    const c=route();
    // sediment-light detachment-limited incision, depressions filled (alluviated) at a low grade
    for(let k=0;k<c;k++){const i=order[k],r=rec[i];if(r<0||base[i])continue;const F=K*dt*Math.sqrt(Q[i])/rd[i];if(h[i]>h[r])h[i]=(h[i]+F*h[r])/(1+F);}
    onStep?.(s+1,steps);
  }
  route(); return {h,rec,Q,fill,order};
}
