/* global process */
import puppeteer from 'puppeteer-core';
import { writeFile, mkdir } from 'node:fs/promises';
import { atmospheres, lifeThemes } from './themes.js';

const output = process.argv[2] ?? '/private/tmp/ambience-profile';
await mkdir(output, {recursive:true});
const browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--enable-unsafe-webgpu','--disable-background-timer-throttling','--disable-renderer-backgrounding']});
const errors=[];
try {
    const page=await browser.newPage();
    page.on('pageerror',e=>errors.push(String(e)));
    page.on('console',m=>{if(m.type()==='error' && !m.text().includes('404')) errors.push(m.text());});
    await page.setViewport({width:1280,height:720,deviceScaleFactor:1});
    await page.goto(process.env.AMBIENCE_URL ?? 'http://127.0.0.1:8765/ambience_lab/',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.ambienceLab || document.querySelector('#status').textContent!=='Initializing WebGPU…',{timeout:60000});
    if(!await page.evaluate(()=>!!window.ambienceLab)) throw new Error(await page.$eval('#status',e=>e.textContent));
    const info=await page.evaluate(()=>({supported:window.ambienceLab.timer.supported,adapter:window.ambienceLab.adapterInfo}));
    if (!info.supported) throw new Error('timestamp-query is unavailable');
    async function measure(atmosphere,aq,life,lq) {
        await page.select('#atmosphere',atmosphere); await page.select('#atmosphere-quality',String(aq));
        await page.select('#life',life); await page.select('#life-quality',String(lq));
        await page.evaluate(()=>window.ambienceLab.timer.reset());
        await page.waitForFunction(()=>window.ambienceLab.timer.frames>=80,{timeout:60000});
        return await page.evaluate(()=>window.ambienceLab.timer.stats());
    }
    const results=[];
    results.push({layer:'baseline',theme:'none',quality:0,stats:await measure('none',0,'none',0)});
    for (const id of Object.keys(atmospheres).filter(x=>x!=='none')) for(const q of [1,2]) {
        const stats=await measure(id,q,'none',0); results.push({layer:'atmosphere',theme:id,quality:q,stats});
        console.log('atmosphere',id,q,JSON.stringify(stats));
    }
    for (const id of Object.keys(lifeThemes).filter(x=>x!=='none')) for(const q of [1,2]) {
        const stats=await measure('none',0,id,q); results.push({layer:'life',theme:id,quality:q,stats});
        console.log('life',id,q,JSON.stringify(stats));
    }
    await page.select('#atmosphere','forest'); await page.select('#atmosphere-quality','2'); await page.select('#life','leaves'); await page.select('#life-quality','2');
    await page.screenshot({path:`${output}/forest.png`});
    errors.push(...await page.evaluate(()=>window.ambienceLab.errors));
    await writeFile(`${output}/profile.json`,JSON.stringify({info,viewport:[1280,720],results,errors},null,2));
    if(errors.length) throw new Error(errors.join('\n'));
} finally { await browser.close(); }
