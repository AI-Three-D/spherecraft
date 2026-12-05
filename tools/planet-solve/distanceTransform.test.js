import {describe,expect,it} from 'vitest';
import {distanceToMask} from './distanceTransform.js';

describe('distance to sampled wet cells',()=>{
    it('matches a brute-force Euclidean reference on rectangular and degenerate grids',()=>{
        for(const [w,h] of [[1,1],[1,9],[9,1],[3,8],[8,3],[9,7]]){
            for(let seed=0;seed<8;seed++){
                const mask=Uint8Array.from({length:w*h},(_,i)=>((i*17+seed*11)%13)<3?1:0);
                const result=distanceToMask(mask,w,h,2.5),wet=[...mask.keys()].filter(i=>mask[i]);
                for(let i=0;i<mask.length;i++){
                    const x=i%w,y=Math.floor(i/w),expected=wet.length?Math.min(...wet.map(j=>Math.hypot(x-j%w,y-Math.floor(j/w))*2.5)):Infinity;
                    if(Number.isFinite(expected))expect(result[i]).toBeCloseTo(expected,10);else expect(result[i]).toBe(Infinity);
                }
            }
        }
    });
    it('rejects malformed or nonpositive grids',()=>{
        expect(()=>distanceToMask(new Uint8Array(4),2,3,1)).toThrow(/grid/);
        expect(()=>distanceToMask(new Uint8Array(4),2,2,0)).toThrow(/grid/);
    });
});
