import {describe,expect,it} from 'vitest';
import {candidateMouths} from './candidateMouths.js';

describe('candidate river mouth inputs',()=>{
    const base={sourceArcM:20,destinationArcM:500,sourceLevelM:100,destinationLevelM:0,halfWidthM:5,landM:64};
    it('passes sea level zero as a destination mouth',()=>{
        const r=candidateMouths(base);
        expect(r.destLevel).toBe(0);
        expect(r.mouths).toHaveLength(2);
        expect(r.mouths[1]).toEqual({s:500,level:0,hw:5,sign:1,landM:64});
        expect(r.mouths[0].level).toBe(r.srcLevel);
    });
    it('accepts a downstream lake and rejects missing, uphill or reversed endpoints',()=>{
        expect(candidateMouths({...base,destinationLevelM:55}).destLevel).toBe(55);
        expect(()=>candidateMouths({...base,destinationLevelM:undefined})).toThrow(/mouth/);
        expect(()=>candidateMouths({...base,destinationLevelM:101})).toThrow(/mouth/);
        expect(()=>candidateMouths({...base,destinationArcM:20})).toThrow(/mouth/);
    });
});
