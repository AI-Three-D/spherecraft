import {describe,expect,it} from 'vitest';
import {evaluateLakeBudgets} from './lakeBudgetGraph.js';

const lakes=[{index:1,key:'high',level:100},{index:2,key:'low',level:90},{index:3,key:'closed',level:20}];
const connections=[{source:1,target:2,status:'candidate'},{source:2,target:0,status:'candidate'}];
const budget=(index,inflow,evap)=>({index,landInflowM3PerYear:inflow,netEvaporationM3PerYear:evap});

describe('partial lake budget graph',()=>{
    it('carries upstream surplus through lower lakes and accounts for dry deficits',()=>{
        const r=evaluateLakeBudgets({lakes,seaLevelM:0,connections,budgets:[budget(1,10,2),budget(2,1,5),budget(3,2,8)]});
        expect(r.lakes.find(x=>x.index===1).outflowM3PerYear).toBe(8);
        expect(r.lakes.find(x=>x.index===2).outflowM3PerYear).toBe(4);
        expect(r.lakes.find(x=>x.index===3).deficitM3PerYear).toBe(6);
        expect(r.summary.candidateOceanOutflowM3PerYear).toBe(4);
        expect(r.summary.globalResidualM3PerYear).toBe(0);
    });
    it('retains surplus if there is no verified outlet',()=>{
        const r=evaluateLakeBudgets({lakes,seaLevelM:0,connections:[],budgets:[budget(1,10,2),budget(2,0,0),budget(3,0,0)]});
        expect(r.lakes.find(x=>x.index===1).state).toBe('surplus-without-verified-outlet');
        expect(r.summary.retainedSurplusM3PerYear).toBe(8);
    });
    it('propagates unknown upstream budget rather than assuming zero',()=>{
        const r=evaluateLakeBudgets({lakes,seaLevelM:0,connections,budgets:[budget(1,null,null),budget(2,5,1),budget(3,0,0)]});
        expect(r.lakes.find(x=>x.index===2).state).toBe('unknown');
        expect(r.summary.globalResidualM3PerYear).toBeNull();
    });
    it('rejects uphill or ambiguous lake edges',()=>{
        expect(()=>evaluateLakeBudgets({lakes,seaLevelM:0,connections:[{source:2,target:1,status:'candidate'}],budgets:[]})).toThrow(/uphill/);
        expect(()=>evaluateLakeBudgets({lakes,seaLevelM:0,connections:[...connections,{source:1,target:0,status:'candidate'}],budgets:[]})).toThrow(/connection/);
        expect(()=>evaluateLakeBudgets({lakes,seaLevelM:100,connections:[{source:1,target:0,status:'candidate'}],budgets:[]})).toThrow(/uphill/);
    });
});
