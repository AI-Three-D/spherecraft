// How aliased is a point-sampled 32 m proto? Compare a 4 m patch: point-sampled at 32 m vs box-filtered to 32 m.
import { readFileSync } from 'node:fs';
import { createGrid, drainage, waterFeatures } from './landscape.mjs';
const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const b=readFileSync(`${B}/fine/custom-0.f32`);const h=new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));const n=1025;
let e=0,k=0;for(let y=8;y<n-8;y+=8)for(let x=8;x<n-8;x+=8){let s=0,w=0;for(let v=-4;v<=4;v++)for(let u=-4;u<=4;u++){const q=(Math.abs(u)===4?.5:1)*(Math.abs(v)===4?.5:1);s+=q*h[(y+v)*n+x+u];w+=q;}e+=(h[y*n+x]-s/w)**2;k++;}
console.log('RMS of sub-32 m content leaking into the 32 m samples:',Math.sqrt(e/k).toFixed(2),'m');
