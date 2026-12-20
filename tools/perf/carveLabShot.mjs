// The carve lab's camera views of a feature, UI hidden (a quick look while shaping a generator).
//   node tools/perf/carveLabShot.mjs LAB_URL OUT_PREFIX [views=floor,bridge]   views: overview rim grazing above below floor bridge far
import puppeteer from 'puppeteer-core';
const [url, out, viewArg = 'floor,bridge'] = process.argv.slice(2);
const keys = { overview: '1', rim: '2', grazing: '3', above: '4', below: '5', floor: '6', bridge: '7', far: '8' };
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
  args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 760 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 400)));
p.on('console', m => { if (m.type() === 'error') console.log('ERROR', m.text().slice(0, 400)); });
await p.goto(url, { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.carveLab?.ready || window.carveLab?.error, { timeout: 300000, polling: 500 });
const err = await p.evaluate(() => window.carveLab.error);
if (err) { console.log('LABERROR', err); }
await p.evaluate(() => document.body.classList.add('hide-ui'));
for (const v of viewArg.split(',')) {
  await p.keyboard.press(keys[v]);
  await new Promise(r => setTimeout(r, 1500));
  await p.evaluate(() => window.carveLab.settle?.({ timeoutMs: 20000, quietFrames: 8 }));
  await new Promise(r => setTimeout(r, 1500));
  await p.screenshot({ path: `${out}-${v}.jpg`, type: 'jpeg', quality: 85 });
  console.log(v, await p.evaluate(() => window.carveLab.error ?? 'ok'));
}
await Promise.race([b.close(), new Promise(r => setTimeout(r, 5000))]);
process.exit(0);
