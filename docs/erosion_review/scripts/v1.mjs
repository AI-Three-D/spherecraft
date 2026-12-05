import { readFileSync } from 'node:fs';
import { createGrid, drainage, evolve, waterFeatures } from './landscape.mjs';
import { createPredictor, FEATURE_COUNT, setAge, terrainFeatures } from './model.mjs';
import { shade, sheet } from './png.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const rd=n=>{const b=readFileSync(`${B}/data/${n}.f32`);return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));};
const grid=createGrid(161,32,-50);const pred=createPredictor(JSON.parse(readFileSync('/Users/okkokauhanen/work/sphere/spherecraft/neural_terrain_lab/model-v3.json')));
for(const set of [[0,1,2],[6,7,4]]){const tiles=[];
for(const i of set){const proto=rd(`holdout-${i}`),rune=rd(`holdout-${i}-runevision`);const f0=drainage(grid,proto,undefined,true);
 const T=evolve(grid,proto,{initialFlow:f0});const f=terrainFeatures(grid,proto,f0);setAge(f,1.6);const o=new Float32Array(2);const st=Float32Array.from(proto,(h,c)=>{pred(f,c*FEATURE_COUNT,o,0);return h+o[0];});
 for(const h of [proto,rune,T.height,st]){const w=waterFeatures(grid,h,drainage(grid,h));tiles.push(shade(h,161,32,{...w,x0:16,x1:145,px:3}));}}
sheet(`${B}/shots/hill-${set.join('')}.png`,tiles,4);}
