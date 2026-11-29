/* global process */
// node forest_lab/geometry/capture.mjs OUTPUT_DIR
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const out=process.argv[2];
if (!out) throw new Error('Provide an output directory');
await mkdir(out,{recursive:true});
const browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless:true,args:['--enable-unsafe-webgpu','--disable-background-timer-throttling','--disable-renderer-backgrounding']});
const errors=[], results=[];
try {
    const page=await browser.newPage();
    page.on('pageerror',e=>errors.push(String(e)));
    page.on('console',m=>{if(m.type()==='error'&&!m.text().startsWith('Failed to load resource:')) errors.push(m.text());});
    await page.setViewport({width:1280,height:760,deviceScaleFactor:1});
    await page.evaluateOnNewDocument(await readFile(new URL('../../tools/perf/terrainDetail/gpuTimer.js',import.meta.url),'utf8'));
    const url=new URL('/forest_lab/geometry/',process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8000');
    await page.goto(url.href,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.forestGeometryLab||document.querySelector('#status').textContent!=='Initializing WebGPU…',{timeout:120000});
    if(!await page.evaluate(()=>!!window.forestGeometryLab)) throw new Error(await page.$eval('#status',e=>e.textContent));
    for(const view of ['ground','edge','aerial']) {
        await page.select('#view',view);
        await page.evaluate(()=>window.forestGeometryLab.device.queue.onSubmittedWorkDone());
        await page.screenshot({path:path.join(out,`${view}.png`)});
        const timing=await page.evaluate(async()=>{
            const timer=window.__gpuTimer,lab=window.forestGeometryLab;
            if(!timer.supported) return null;
            const samples=[];
            for(let i=0;i<9;i++) {
                timer.passes=[];timer.enabled=true;lab.draw();
                await lab.device.queue.onSubmittedWorkDone();timer.enabled=false;await timer.drain();
                if(i>=2) samples.push(Object.fromEntries(timer.passes.map(p=>[p.label,(p.end-p.begin)/1e6])));
            }
            return samples;
        });
        results.push({view,timing});
        console.log(view,timing ? 'captured GPU timings' : 'timestamps unavailable');
    }
    errors.push(...await page.evaluate(()=>window.forestGeometryLab.errors));
    await writeFile(path.join(out,'report.json'),JSON.stringify({viewport:[1280,760],results,errors},null,2));
    if(errors.length) throw new Error(errors.join('\n'));
} finally { await browser.close(); }
