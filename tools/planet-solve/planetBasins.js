// Climate-aware *proposals* for closed basins on a cube sphere. The caller's
// water mask and stages are inputs and are never changed. The filled surface
// is a routing diagnostic, not a lake or river surface. Lake outlets, local
// stages, sediment and storage history require separate authority.
import { makeNeighbors, MinHeap } from '../../core/world/hydrology/waterGraph.js';

export function proposePlanetBasins({N, radiusM, height, waterKind, waterLevel, runoff, lakeNetEvaporation, minimumDepthM = .5}) {
    if (!Number.isInteger(N) || N < 2 || !Number.isFinite(radiusM) || radiusM <= 0 ||
        !Number.isFinite(minimumDepthM) || minimumDepthM < 0) throw new Error('Invalid planet basin settings');
    const nn=N*N,count=6*nn;
    for (const [name,a] of Object.entries({height,waterKind,waterLevel,runoff,lakeNetEvaporation})) {
        if (!a || a.length!==count) throw new Error(`${name} must cover the cube sphere`);
    }
    const faceArea=new Float64Array(nn);let relativeArea=0;
    for(let j=0;j<N;j++)for(let i=0;i<N;i++){
        const x=2*(i+.5)/N-1,y=2*(j+.5)/N-1,a=(1+x*x+y*y)**-1.5;
        faceArea[j*N+i]=a;relativeArea+=a;
    }
    const scale=4*Math.PI*radiusM*radiusM/(6*relativeArea);
    for(let i=0;i<nn;i++)faceArea[i]*=scale;
    const surface=new Float64Array(count),filled=new Float64Array(count).fill(Infinity);
    const parent=new Int32Array(count).fill(-1),order=new Int32Array(count),rank=new Int32Array(count);
    const seen=new Uint8Array(count),heap=new MinHeap(1<<16),neighbors=makeNeighbors(N);
    let lowest=0,roots=0;
    for(let c=0;c<count;c++){
        const kind=waterKind[c],h=height[c],r=runoff[c],ev=lakeNetEvaporation[c];
        if(![0,1,2].includes(kind)||!Number.isFinite(h)||!Number.isFinite(r)||r<0||!Number.isFinite(ev))throw new Error('Invalid terrain or climate');
        if(kind&&(!Number.isFinite(waterLevel[c])||h>waterLevel[c]))throw new Error('Invalid supplied water stage');
        surface[c]=kind?waterLevel[c]:h;
        if(surface[c]<surface[lowest])lowest=c;
        if(kind){filled[c]=surface[c];seen[c]=1;heap.push(surface[c],c);roots++;}
    }
    if(!roots){filled[lowest]=surface[lowest];seen[lowest]=1;heap.push(surface[lowest],lowest);}
    let popped=0;
    while(heap.size){
        const c=heap.pop();rank[c]=popped;order[popped++]=c;
        const {list,count:length}=neighbors(c);
        for(let k=0;k<length;k++){
            const o=list[k];if(seen[o])continue;
            seen[o]=1;filled[o]=Math.max(surface[o],filled[c]);parent[o]=c;heap.push(filled[o],o);
        }
    }
    if(popped!==count)throw new Error('Cube grid is disconnected');
    const component=new Int32Array(count).fill(-1),groups=[];
    const candidate=c=>!waterKind[c] && filled[c]-surface[c]>minimumDepthM;
    for(let c=0;c<count;c++){
        if(component[c]>=0||!candidate(c))continue;
        const id=groups.length,stack=[c],cells=[];component[c]=id;
        while(stack.length){
            const a=stack.pop();cells.push(a);
            const {list,count:length}=neighbors(a);
            for(let k=0;k<length;k++){
                const b=list[k];
                if(component[b]<0&&candidate(b)&&filled[b]===filled[a]){component[b]=id;stack.push(b);}
            }
        }
        groups.push(cells);
    }
    const total=count+groups.length,receiver=new Int32Array(total).fill(-1),q=new Float64Array(total),active=new Uint8Array(total);
    const nodeOf=c=>component[c]<0?c:count+component[c];
    for(let c=0;c<count;c++){
        if(component[c]>=0)continue;
        active[c]=1;q[c]=waterKind[c]?0:runoff[c]*faceArea[c%nn];
        if(!waterKind[c]&&parent[c]>=0)receiver[c]=nodeOf(parent[c]);
    }
    const data=[];
    for(let i=0;i<groups.length;i++){
        const cells=groups[i],node=count+i;active[node]=1;
        let exit=-1,exitCell=-1,exitRank=Infinity,fullEvap=0,dryRunoff=0;
        for(const c of cells){
            const to=parent[c];
            if(to>=0&&component[to]!==i&&(rank[to]<exitRank||(rank[to]===exitRank&&to<exit))){exit=to;exitCell=c;exitRank=rank[to];}
            fullEvap+=lakeNetEvaporation[c]*faceArea[c%nn];
            dryRunoff+=runoff[c]*faceArea[c%nn];
        }
        if(exit>=0)receiver[node]=nodeOf(exit);
        data.push({cells,spill:filled[cells[0]],fullEvap,dryRunoff,exitCell});
    }
    const indegree=new Uint32Array(total);
    for(let c=0;c<total;c++)if(active[c]&&receiver[c]>=0)indegree[receiver[c]]++;
    const queue=new Int32Array(total);let head=0,tail=0,activeCount=0;
    for(let c=0;c<total;c++)if(active[c]){activeCount++;if(!indegree[c])queue[tail++]=c;}
    const basins=[];
    while(head<tail){
        const c=queue[head++],to=receiver[c];let flow=q[c];
        if(!Number.isFinite(flow))throw new Error('Basin discharge overflow');
        if(c>=count){
            const basin=data[c-count],fullBalance=flow-basin.fullEvap;
            if(!Number.isFinite(fullBalance))throw new Error('Basin water balance overflow');
            let released=0,state='terminal',stage=null,wetCells=0,bandCells=0,bandFraction=null;
            let dryRunoff=basin.dryRunoff,actualEvap=0;
            if(fullBalance>0){
                released=fullBalance;state='overflow';stage=basin.spill;wetCells=basin.cells.length;
                dryRunoff=0;actualEvap=basin.fullEvap;
            }else{
                let available=flow+basin.dryRunoff,submergedRunoff=0;
                const sorted=basin.cells.slice().sort((a,b)=>surface[a]-surface[b]||a-b);
                for(let j=0;j<sorted.length;){
                    if(available<=0)break;
                    let k=j+1;while(k<sorted.length&&surface[sorted[k]]===surface[sorted[j]])k++;
                    let bandRain=0,bandEvap=0;
                    for(let x=j;x<k;x++){const id=sorted[x];bandRain+=runoff[id]*faceArea[id%nn];bandEvap+=lakeNetEvaporation[id]*faceArea[id%nn];}
                    const demand=bandRain+bandEvap;stage=surface[sorted[j]];
                    if(demand>0&&available<demand){
                        bandCells=k-j;bandFraction=available/demand;submergedRunoff+=bandFraction*bandRain;actualEvap+=bandFraction*bandEvap;break;
                    }
                    available-=demand;wetCells+=k-j;submergedRunoff+=bandRain;actualEvap+=bandEvap;j=k;
                }
                dryRunoff=basin.dryRunoff-submergedRunoff;
            }
            const residual=flow+dryRunoff-actualEvap-released;
            if(Math.abs(residual)>1e-10*Math.max(1,Math.abs(flow)+Math.abs(dryRunoff)+Math.abs(actualEvap)+Math.abs(released)))throw new Error('Basin water budget did not balance');
            basins.push({id:c-count,cells:basin.cells.length,spillM:basin.spill,state,externalInflowM3PerYear:flow,
                fullNetEvaporationM3PerYear:basin.fullEvap,fullBalanceM3PerYear:fullBalance,estimatedStageM:stage,
                estimatedWetCells:wetCells,unresolvedFlatBandCells:bandCells,unresolvedFlatBandFraction:bandFraction,
                estimatedDryRunoffM3PerYear:dryRunoff,estimatedNetEvaporationM3PerYear:actualEvap,
                outflowM3PerYear:released,balanceResidualM3PerYear:residual,outletCell:basin.exitCell,outletNode:to});
            if(basin.exitCell>=0)q[basin.exitCell]=released;
            flow=released;
        }
        if(to>=0){q[to]+=flow;if(--indegree[to]===0)queue[tail++]=to;}
    }
    if(tail!==activeCount)throw new Error('Collapsed basin graph contains a cycle');
    // A minimum-elevation seed on a waterless planet is a routing device,
    // not an ocean or an established lake. Expose its unresolved inflow.
    const closedBoundary=roots?null:{state:'unresolved',rootCell:lowest,routedInflowM3PerYear:q[lowest],
        reason:'no supplied water; storage and evaporation at the root are not solved'};
    return {filled,component,parent,discharge:q.subarray(0,count),basins,closedBoundary};
}
