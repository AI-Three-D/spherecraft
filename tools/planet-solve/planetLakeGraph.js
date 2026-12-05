// Order-independent lake-connection *candidates* on one global cube grid.
// The caller supplies every wet cell, level and lake ID. Multi-source
// priority flood finds saddles between those roots. Proposed paths have a
// nonincreasing stage and a bounded required cut. No water, river field,
// erosion, discharge or lake outlet is published by this module.
import {cellDir, makeNeighbors, MinHeap} from '../../core/world/hydrology/waterGraph.js';

export function fitConstrainedProfile(lower,upper,distances,sourceLevel,targetLevel,preferred,
    {maxSlope=.1,minSlope=0}={}) {
    const n=lower.length;
    if(n<2||upper.length!==n||preferred.length!==n||distances.length!==n-1||
       ![sourceLevel,targetLevel,maxSlope,minSlope].every(Number.isFinite)||minSlope<0||maxSlope<minSlope||
       !Array.from(lower).every(Number.isFinite)||!Array.from(upper).every(Number.isFinite)||
       !Array.from(preferred).every(Number.isFinite)||!Array.from(distances).every(x=>Number.isFinite(x)&&x>0))throw new Error('Invalid stage profile inputs');
    for(let i=0;i<n;i++)if(lower[i]>upper[i])return null;
    if(sourceLevel<lower[0]-1e-9||sourceLevel>upper[0]+1e-9||
       targetLevel<lower[n-1]-1e-9||targetLevel>upper[n-1]+1e-9)return null;
    const lo=new Float64Array(n),hi=new Float64Array(n);
    lo[n-1]=hi[n-1]=targetLevel;
    for(let i=n-2;i>0;i--){
        lo[i]=Math.max(lower[i],lo[i+1]+minSlope*distances[i]);
        hi[i]=Math.min(upper[i],hi[i+1]+maxSlope*distances[i]);
        if(lo[i]>hi[i]+1e-9)return null;
    }
    if(sourceLevel<lo[1]+minSlope*distances[0]-1e-9||sourceLevel>hi[1]+maxSlope*distances[0]+1e-9)return null;
    const stages=new Array(n);stages[0]=sourceLevel;
    for(let i=1;i<n-1;i++){
        const lower=Math.max(lo[i],stages[i-1]-maxSlope*distances[i-1]);
        const upper=Math.min(hi[i],stages[i-1]-minSlope*distances[i-1]);
        if(lower>upper+1e-9)return null;
        stages[i]=Math.max(lower,Math.min(upper,preferred[i]));
    }
    stages[n-1]=targetLevel;
    return stages;
}

export function fitStageProfile(ground, distances, sourceLevel, targetLevel,
    {maxCutM=24,maxWaterAboveGroundM=2,maxSlope=.1,minSlope=0}={}) {
    if(![maxCutM,maxWaterAboveGroundM].every(Number.isFinite)||maxCutM<0||maxWaterAboveGroundM<0)throw new Error('Invalid stage profile inputs');
    const lower=Array.from(ground,h=>h-maxCutM),upper=Array.from(ground,h=>h+maxWaterAboveGroundM),
        preferred=Array.from(ground,h=>h+.2);
    lower[0]=upper[0]=sourceLevel;lower[ground.length-1]=upper[ground.length-1]=targetLevel;
    return fitConstrainedProfile(lower,upper,distances,sourceLevel,targetLevel,preferred,{maxSlope,minSlope});
}

export function proposeLakeConnections({N,radiusM,height,waterKind,waterLevel,lakeIndex,lakes,
    seaLevelM,maxCutM=24,maxLengthM=32800,minDropM=.1,maxWaterAboveGroundM=2,maxSlope=.1,minSlope=0}) {
    if(!Number.isInteger(N)||N<2||![radiusM,seaLevelM,maxCutM,maxLengthM,minDropM,maxWaterAboveGroundM,maxSlope,minSlope].every(Number.isFinite)||
       radiusM<=0||maxCutM<0||maxLengthM<=0||minDropM<0||maxWaterAboveGroundM<0||minSlope<0||maxSlope<minSlope||!Array.isArray(lakes))throw new Error('Invalid lake graph settings');
    const count=6*N*N;
    for(const [name,a] of Object.entries({height,waterKind,waterLevel,lakeIndex}))if(!a||a.length!==count)throw new Error(`${name} must cover the planet`);
    const records=new Map();
    for(const lake of lakes){
        if(!Number.isInteger(lake.index)||lake.index<1||lake.index>2147483647||records.has(lake.index)||!Number.isFinite(lake.level)||typeof lake.key!=='string')throw new Error('Invalid lake records');
        records.set(lake.index,lake);
    }
    const surface=new Float64Array(count),filled=new Float64Array(count).fill(Infinity),parent=new Int32Array(count).fill(-1),
        owner=new Int32Array(count).fill(-1),seen=new Uint8Array(count),heap=new MinHeap(1<<16),neighbors=makeNeighbors(N);
    const observed=new Set();let roots=0;
    for(let c=0;c<count;c++){
        const kind=waterKind[c],h=height[c],id=lakeIndex[c];
        if(![0,1,2].includes(kind)||!Number.isFinite(h))throw new Error('Invalid terrain or water kind');
        if(kind&&(!Number.isFinite(waterLevel[c])||h>waterLevel[c]))throw new Error('Invalid water bed or stage');
        if(kind===1){
            const lake=records.get(id);
            if(!lake||Math.abs(lake.level-waterLevel[c])>.04)throw new Error('Lake sample has no matching owner and stage');
            owner[c]=id;observed.add(id);
        }else if(kind===2){if(id!==0||Math.abs(waterLevel[c]-seaLevelM)>.04)throw new Error('Invalid ocean ownership');owner[c]=0;}
        else if(id!==0)throw new Error('Dry land cannot own a lake');
        surface[c]=kind?waterLevel[c]:h;
        if(kind){filled[c]=surface[c];seen[c]=1;heap.push(filled[c],c);roots++;}
    }
    if(!roots)return {connections:[],unobserved:[...records.keys()].sort((a,b)=>a-b),summary:{wetRoots:0,observedLakes:0,candidates:0}};
    let popped=0;
    while(heap.size){
        const c=heap.pop();popped++;
        const {list,count:length}=neighbors(c);
        for(let k=0;k<length;k++){
            const d=list[k];if(seen[d])continue;
            seen[d]=1;filled[d]=Math.max(surface[d],filled[c]);parent[d]=c;owner[d]=owner[c];heap.push(filled[d],d);
        }
    }
    if(popped!==count)throw new Error('Planet graph is disconnected');
    const best=new Map();
    const level=id=>id===0?seaLevelM:records.get(id).level;
    const consider=(source,target,a,b,spill)=>{
        if(source<=0||source===target||target<0)return;
        const src=level(source),dst=level(target);
        if(dst>src-minDropM||spill>src+maxCutM)return;
        const old=best.get(source);
        if(!old||spill<old.spill||(spill===old.spill&&(a<old.a||(a===old.a&&b<old.b))))best.set(source,{target,a,b,spill});
    };
    for(let c=0;c<count;c++){
        const {list,count:length}=neighbors(c);
        for(let k=0;k<length;k++){
            const d=list[k];if(d<=c||owner[c]===owner[d])continue;
            const spill=Math.max(filled[c],filled[d]);
            consider(owner[c],owner[d],c,d,spill);consider(owner[d],owner[c],d,c,spill);
        }
    }
    const chord=(a,b)=>{
        const x=cellDir(a,N),y=cellDir(b,N);
        return radiusM*Math.hypot(x[0]-y[0],x[1]-y[1],x[2]-y[2]);
    };
    const connections=[];
    for(const [source,edge] of [...best].sort((a,b)=>a[0]-b[0])){
        const first=[];for(let c=edge.a;c>=0;c=parent[c])first.push(c);
        first.reverse();const second=[];for(let c=edge.b;c>=0;c=parent[c])second.push(c);
        const path=first.concat(second);
        let length=0;const distances=[];
        for(let i=1;i<path.length;i++){const d=chord(path[i-1],path[i]);distances.push(d);length+=d;}
        let reason=null,stages=[];
        if(length>maxLengthM)reason='length-cap';
        const targetLevel=level(edge.target),sourceLevel=level(source);
        if(!reason){
            stages=fitStageProfile(path.map(i=>surface[i]),distances,sourceLevel,targetLevel,
                {maxCutM,maxWaterAboveGroundM,maxSlope,minSlope});
            if(!stages){reason='stage-profile-constraints';stages=[];}
        }
        let maxCut=0,maxDepth=0,maxDrop=0;
        if(!reason)for(let i=1;i+1<path.length;i++){
            maxCut=Math.max(maxCut,surface[path[i]]-stages[i]);
            maxDepth=Math.max(maxDepth,stages[i]-surface[path[i]]);
            maxDrop=Math.max(maxDrop,stages[i-1]-stages[i]);
        }
        if(!reason&&path.length>1)maxDrop=Math.max(maxDrop,stages.at(-2)-stages.at(-1));
        connections.push({source,sourceKey:records.get(source).key,target:edge.target,
            targetKey:edge.target===0?null:records.get(edge.target).key,spillM:edge.spill,lengthM:length,
            status:reason??'candidate',maximumRequiredCutM:reason?null:maxCut,maximumWaterAboveGroundM:reason?null:maxDepth,
            maximumStepDropM:reason?null:maxDrop,path:reason?[]:path,stages:reason?[]:stages});
    }
    const unobserved=[...records.keys()].filter(id=>!observed.has(id)).sort((a,b)=>a-b);
    return {connections,unobserved,summary:{wetRoots:roots,observedLakes:observed.size,candidates:connections.filter(c=>c.status==='candidate').length,
        rejected:connections.filter(c=>c.status!=='candidate').length,unconnectedObserved:observed.size-best.size}};
}
