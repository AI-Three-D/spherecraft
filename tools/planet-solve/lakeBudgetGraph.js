// Route *partial, provisional* lake water budgets on a supplied candidate DAG.
// No river is published: surveyed areas, catchments and outlets remain incomplete.
export function evaluateLakeBudgets({lakes,connections,budgets,seaLevelM}) {
    if(!Array.isArray(lakes)||!Array.isArray(connections)||!Array.isArray(budgets)||!Number.isFinite(seaLevelM))throw new Error('Lake, connection, budget and sea-level records are required');
    const record=new Map(),budget=new Map(),edges=new Map();
    for(const l of lakes){
        if(!Number.isInteger(l.index)||l.index<1||record.has(l.index)||!Number.isFinite(l.level))throw new Error('Invalid lake records');
        record.set(l.index,l);
    }
    for(const b of budgets){
        if(!record.has(b.index)||budget.has(b.index))throw new Error('Invalid lake budget owner');
        if(b.landInflowM3PerYear!==null&&(!Number.isFinite(b.landInflowM3PerYear)||b.landInflowM3PerYear<0))throw new Error('Invalid lake inflow');
        if(b.netEvaporationM3PerYear!==null&&!Number.isFinite(b.netEvaporationM3PerYear))throw new Error('Invalid lake evaporation');
        if((b.landInflowM3PerYear===null)!==(b.netEvaporationM3PerYear===null))throw new Error('Incomplete lake budget');
        budget.set(b.index,b);
    }
    for(const c of connections){
        if(c.status!=='candidate')continue;
        if(!record.has(c.source)||edges.has(c.source)||!Number.isInteger(c.target)||c.target<0||
           (c.target===0&&seaLevelM>=record.get(c.source).level)||
           (c.target!==0&&(!record.has(c.target)||record.get(c.target).level>=record.get(c.source).level)))throw new Error('Invalid or uphill lake connection');
        edges.set(c.source,c.target);
    }
    const incoming=new Map(),unknownIncoming=new Set(),result=[],ordered=[...record.values()].sort((a,b)=>b.level-a.level||a.index-b.index);
    let localBalance=0,deficit=0,ocean=0,held=0,unknown=0;
    for(const lake of ordered){
        const b=budget.get(lake.index),upstream=incoming.get(lake.index)??0,to=edges.get(lake.index);
        if(!b||b.landInflowM3PerYear===null||unknownIncoming.has(lake.index)){
            unknown++;
            if(to!==undefined&&to!==0)unknownIncoming.add(to);
            result.push({index:lake.index,key:lake.key,state:'unknown',upstreamM3PerYear:upstream,target:to??null});
            continue;
        }
        const local=b.landInflowM3PerYear-b.netEvaporationM3PerYear;
        const balance=local+upstream;
        if(!Number.isFinite(balance))throw new Error('Lake balance overflow');
        localBalance+=local;
        let state='deficit',outflow=0,stored=0,shortfall=0;
        if(balance>0){
            if(to===undefined){state='surplus-without-verified-outlet';stored=balance;held+=balance;}
            else {state='candidate-overflow';outflow=balance;if(to===0)ocean+=outflow;else incoming.set(to,(incoming.get(to)??0)+outflow);}
        }else{shortfall=-balance;deficit+=shortfall;}
        result.push({index:lake.index,key:lake.key,state,target:to??null,localBalanceM3PerYear:local,
            upstreamM3PerYear:upstream,outflowM3PerYear:outflow,retainedSurplusM3PerYear:stored,deficitM3PerYear:shortfall});
    }
    // Unknown upstreams make a global numerical total incomplete; do not
    // disguise those missing terms as zero in the reported budget.
    const residual=unknown?null:localBalance+deficit-ocean-held;
    if(residual!==null&&Math.abs(residual)>1e-10*Math.max(1,Math.abs(localBalance)+deficit+ocean+held))throw new Error('Lake graph budget did not balance');
    return {lakes:result,summary:{candidateConnections:edges.size,unknownLakes:unknown,
        candidateOceanOutflowM3PerYear:ocean,retainedSurplusM3PerYear:held,deficitM3PerYear:deficit,
        localBalanceM3PerYear:localBalance,globalResidualM3PerYear:residual}};
}
