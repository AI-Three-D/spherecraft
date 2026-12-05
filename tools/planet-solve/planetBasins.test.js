import { describe, expect, it } from 'vitest';
import { makeNeighbors } from '../../core/world/hydrology/waterGraph.js';
import { proposePlanetBasins } from './planetBasins.js';

function fixture() {
    const N=5,n=6*N*N,height=new Float64Array(n).fill(10),waterKind=new Uint8Array(n);
    const waterLevel=new Float64Array(n).fill(NaN),runoff=new Float64Array(n),lakeNetEvaporation=new Float64Array(n).fill(1);
    waterKind[0]=2;height[0]=-1;waterLevel[0]=0;
    const near=makeNeighbors(N)(0),exclude=new Set([...near.list.subarray(0,near.count),0]);
    const pit=[...height.keys()].find(c=>!exclude.has(c));height[pit]=0;
    return {N,radiusM:100,height,waterKind,waterLevel,runoff,lakeNetEvaporation,pit};
}

describe('planet basin proposals',()=>{
    it('does not invent a lake in a dry basin without water',()=>{
        const input=fixture(),before=input.waterKind.slice();
        const r=proposePlanetBasins(input);
        expect(r.basins.length).toBeGreaterThan(0);
        expect(r.basins.every(b=>b.state==='terminal'&&b.estimatedStageM===null)).toBe(true);
        expect(input.waterKind).toEqual(before);
        expect(input.height[input.pit]).toBe(0);
    });
    it('accounts for potential precipitation without creating a water mask',()=>{
        const input=fixture();input.lakeNetEvaporation.fill(-1);
        const r=proposePlanetBasins(input);
        expect(r.basins.some(b=>b.state==='overflow'&&b.outflowM3PerYear>0)).toBe(true);
        expect(r.basins.every(b=>Math.abs(b.balanceResidualM3PerYear)<1e-8)).toBe(true);
        for(const b of r.basins) if(b.outletCell>=0) expect(r.discharge[b.outletCell]).toBe(b.outflowM3PerYear);
        expect(input.waterKind.reduce((a,b)=>a+b,0)).toBe(2);
    });
    it('keeps a flat dry planet dry and is deterministic',()=>{
        const input=fixture();input.waterKind.fill(0);input.height.fill(-10);
        const a=proposePlanetBasins(input),b=proposePlanetBasins(input);
        expect(a.basins).toHaveLength(0);
        expect(a.parent).toEqual(b.parent);
        expect(a.component.every(v=>v===-1)).toBe(true);
        expect(a.closedBoundary.state).toBe('unresolved');
        expect(a.closedBoundary.routedInflowM3PerYear).toBe(0);
    });
    it('reports all runoff at an unresolved root on a flat waterless planet',()=>{
        const input=fixture();input.waterKind.fill(0);input.height.fill(0);input.runoff.fill(.5);
        const r=proposePlanetBasins(input);
        expect(r.closedBoundary.state).toBe('unresolved');
        expect(r.closedBoundary.routedInflowM3PerYear).toBeCloseTo(.5*4*Math.PI*input.radiusM**2,7);
        expect(input.waterKind.every(v=>v===0)).toBe(true);
    });
    it('rejects invalid water and climate',()=>{
        const input=fixture();input.waterLevel[0]=-2;
        expect(()=>proposePlanetBasins(input)).toThrow(/stage/);
        input.waterLevel[0]=0;input.runoff[1]=-1;
        expect(()=>proposePlanetBasins(input)).toThrow(/climate/);
    });
});
