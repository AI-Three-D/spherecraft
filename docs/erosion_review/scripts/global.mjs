import puppeteer from '/Users/okkokauhanen/work/sphere/spherecraft/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { writeFileSync } from 'node:fs';
const N=+process.argv[2];const B='/private/tmp/claude-501/-Users-okkokauhanen-work-sphere-spherecraft/9970e9df-977d-4a42-8cf5-9c6d18d9adff/scratchpad';
const br=await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--enable-unsafe-webgpu','--enable-dawn-features=allow_unsafe_apis']});
const pg=await br.newPage();await pg.goto('http://127.0.0.1:8000/neural_terrain_lab/probe.html');
await pg.evaluate(async()=>{const {createLabDevice,createPlanetSampler}=await import('/neural_terrain_lab/gpu.js');const {device}=await createLabDevice();window.s=await createPlanetSampler(device);});
const faces=[];for(let f=0;f<6;f++){const t=Date.now();const b64=await pg.evaluate(async(f,N)=>{const {faceUVToDir}=await import('/core/world/hydrology/waterGraph.js');const d=new Float32Array(N*N*4);
 for(let y=0;y<N;y++)for(let x=0;x<N;x++){const v=faceUVToDir(f,(x+.5)/N,(y+.5)/N);const a=Array.isArray(v)?v:[v.x,v.y,v.z];const l=Math.hypot(...a);d.set([a[0]/l,a[1]/l,a[2]/l],(y*N+x)*4);}
 const {heights}=await window.s.sample(d);const by=new Uint8Array(heights.buffer);let b='';for(let i=0;i<by.length;i+=8192)b+=String.fromCharCode(...by.subarray(i,i+8192));return btoa(b);},f,N);
 faces.push(Buffer.from(b64,'base64'));console.log('face',f,((Date.now()-t)/1000).toFixed(1)+'s');}
writeFileSync(`${B}/global-${N}.f32`,Buffer.concat(faces));await br.close();
