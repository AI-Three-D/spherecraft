import { describe, expect, it } from 'vitest';
import { fitConstrainedProfile, fitStageProfile, proposeLakeConnections } from './planetLakeGraph.js';

function fixture(){
    const N=5,n=6*N*N,height=new Float64Array(n).fill(120),waterKind=new Uint8Array(n),
        waterLevel=new Float64Array(n).fill(NaN),lakeIndex=new Uint32Array(n);
    waterKind[0]=2;height[0]=-1;waterLevel[0]=0;
    waterKind[60]=1;height[60]=90;waterLevel[60]=100;lakeIndex[60]=1;
    return {N,radiusM:100,height,waterKind,waterLevel,lakeIndex,lakes:[{index:1,key:'lake-a',level:100}],
        seaLevelM:0,maxCutM:24,maxLengthM:10000,maxSlope:5};
}

describe('global lake connection candidates',()=>{
    it('keeps supplied water and produces only bounded downhill candidates',()=>{
        const input=fixture(),before=input.waterKind.slice(),r=proposeLakeConnections(input);
        expect(input.waterKind).toEqual(before);
        expect(r.summary.candidates).toBe(1);
        const c=r.connections[0];
        expect(c.sourceKey).toBe('lake-a');expect(c.target).toBe(0);
        expect(c.maximumRequiredCutM).toBeLessThanOrEqual(24);
        expect(c.stages[0]).toBe(100);expect(c.stages.at(-1)).toBe(0);
        for(let i=1;i<c.stages.length;i++)expect(c.stages[i]).toBeLessThanOrEqual(c.stages[i-1]);
        expect(c.path.length).toBe(c.stages.length);
    });
    it('reports unobserved lake records rather than inventing their water',()=>{
        const input=fixture();input.lakes.push({index:2,key:'unsampled',level:50});
        expect(proposeLakeConnections(input).unobserved).toEqual([2]);
    });
    it('rejects inconsistent ownership and stage',()=>{
        const input=fixture();input.lakeIndex[60]=2;
        expect(()=>proposeLakeConnections(input)).toThrow(/owner/);
        input.lakeIndex[60]=1;input.waterLevel[60]=99;
        expect(()=>proposeLakeConnections(input)).toThrow(/stage/);
    });
    it('does not generate connections on an entirely dry planet',()=>{
        const input=fixture();input.waterKind.fill(0);input.lakeIndex.fill(0);
        const r=proposeLakeConnections(input);
        expect(r.connections).toHaveLength(0);expect(r.unobserved).toEqual([1]);
    });
    it('rejects perched water and drops steeper than the allowed profile',()=>{
        const opts={maxCutM:2,maxWaterAboveGroundM:1,maxSlope:.3};
        const stages=fitStageProfile([10,8,6,4],[10,10,10],10,4,opts);
        expect(stages).not.toBeNull();
        for(let i=1;i<stages.length;i++){
            expect(stages[i]).toBeLessThanOrEqual(stages[i-1]);
            expect(stages[i-1]-stages[i]).toBeLessThanOrEqual(3+1e-9);
        }
        expect(fitStageProfile([10,-10,6,4],[10,10,10],10,4,opts)).toBeNull();
        expect(fitStageProfile([10,8,6,0],[1,1,1],10,0,opts)).toBeNull();
    });
    it('holds supplied intermediate water at its exact level',()=>{
        const lower=[10,10,4,4],upper=[10,10,10,4],preferred=[10,10,7,4],dist=[10,10,10];
        const stages=fitConstrainedProfile(lower,upper,dist,10,4,preferred,{maxSlope:.4});
        expect(stages).not.toBeNull();expect(stages[1]).toBe(10);
        expect(fitConstrainedProfile([10,4,10,4],[10,4,10,4],dist,10,4,preferred,{maxSlope:1})).toBeNull();
    });
    it('never returns a profile outside any supplied bound or slope limit',()=>{
        let seed=931;
        const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
        for(let trial=0;trial<300;trial++){
            const n=12,lower=[],upper=[],preferred=[],distance=new Array(n-1).fill(2);
            for(let i=0;i<n;i++){
                const centre=10-i*.8+(rand()-.5)*3;
                lower.push(centre-2*rand());upper.push(centre+2*rand());preferred.push(centre);
            }
            lower[0]=upper[0]=10;lower[n-1]=upper[n-1]=1;
            const result=fitConstrainedProfile(lower,upper,distance,10,1,preferred,{maxSlope:1});
            if(!result)continue;
            expect(result[0]).toBe(10);expect(result.at(-1)).toBe(1);
            for(let i=0;i<n;i++){
                expect(result[i]).toBeGreaterThanOrEqual(lower[i]-1e-9);
                expect(result[i]).toBeLessThanOrEqual(upper[i]+1e-9);
                if(i){expect(result[i]).toBeLessThanOrEqual(result[i-1]+1e-9);expect(result[i-1]-result[i]).toBeLessThanOrEqual(2+1e-9);}
            }
        }
    });
});
