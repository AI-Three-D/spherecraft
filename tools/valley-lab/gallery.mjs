import process from 'node:process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const [out, mode = 'check'] = process.argv.slice(2);
if (!out) throw new Error('Usage: gallery.mjs OUTPUT [check|all|soft|irregular]');
await mkdir(out, { recursive: true });
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1480, height: 1120, deviceScaleFactor: 1 });
    page.setDefaultTimeout(95000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const url = new URL('/valley_lab/', labUrl);
    url.searchParams.set('site', 'alpine');
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.valleyLab || !document.querySelector('#run').disabled, { timeout: 55000 });
    if (!await page.evaluate(() => !!window.valleyLab)) {
        throw new Error([await page.$eval('#status', el => el.textContent), ...errors].join('\n'));
    }
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const pictures = [];
    const shot = async (file, label, onlyCanvas = true) => {
        await settle();
        const path = join(out, `${file}.jpg`);
        if (onlyCanvas) await (await page.$('.comparisons')).screenshot({ path, type: 'jpeg', quality: 87 });
        else await page.screenshot({ path, type: 'jpeg', quality: 87, fullPage: true });
        pictures.push({ file: `${file}.jpg`, label });
    };
    const run = changes => page.evaluate(async changes => {
        for (const [id, value] of Object.entries(changes)) {
            const n = document.getElementById(id);
            if (n.type === 'checkbox') n.checked = value;
            else n.value = value;
            n.dispatchEvent(new Event('change'));
        }
        await window.valleyLab.compare();
        return window.valleyLab.summary();
    }, changes);
    const style = (camera, material) => page.evaluate(({ camera, material }) => {
        document.querySelector('#camera').value = camera;
        document.querySelector('#material').value = material;
        window.valleyLab.render();
    }, { camera, material });
    const summary = {};
    if (mode === 'soft' || mode === 'irregular') {
        const sites = await page.$$eval('#site option', options => options.map(o => [o.value, o.textContent]));
        const presets = ['gorges', 'ravines', 'alluvial', 'alluvial', 'terraces'];
        for (const [i, [site, name]] of sites.entries()) {
            const tag = `${site}-soft`;
            summary[tag] = await run({ site, method: 'screened', preset: presets[i], fine: true,
                parent: mode === 'irregular' ? 'irregular' : 'banks' });
            await style('ground', '1');
            await shot(`${tag}-ground`, `${name} · Soft profile · Ground materials`);
            await style('overhead', '0');
            await shot(`${tag}-hillshade`, `${name} · Soft profile · Overhead hillshade`);
            await style('overhead', '1');
            await shot(`${tag}-materials`, `${name} · Soft profile · Overhead materials`);
        }
    } else if (mode === 'all') {
        const { KNOBS, PRESETS } = await import('../../valley_lab/presets.js');
        const sites = await page.$$eval('#site option', options => options.map(o => [o.value, o.textContent]));
        for (const [site, name] of sites) {
            for (const [preset, styleConfig] of Object.entries(PRESETS)) {
                const tag = `${site}-${preset}`;
                summary[tag] = await run({ site, method: 'hybrid', preset });
                await style('overhead', '0');
                await shot(`${tag}-hillshade-overhead`, `${name} · ${styleConfig.name} · Overhead hillshade`);
                await style('ground', '0');
                await shot(`${tag}-hillshade-ground`, `${name} · ${styleConfig.name} · Ground hillshade`);
                await style('overhead', '1');
                await shot(`${tag}-materials-overhead`, `${name} · ${styleConfig.name} · Overhead materials`);
                await style('ground', '1');
                await shot(`${tag}-materials-ground`, `${name} · ${styleConfig.name} · Ground materials`);
            }
            await run({ site, method: 'hybrid', preset: 'mapped' });
            await style('overhead', '2');
            await shot(`${site}-styles`, `${name} · Regional style map`);
            console.log('Gallery', site);
        }
        for (const knob of KNOBS) {
            for (const [level, value] of [['low', knob.min], ['mid', (knob.min + knob.max) * 0.5], ['high', knob.max]]) {
                const tag = `sweep-${knob.key}-${level}`;
                summary[tag] = await run({ site: 'alpine', method: 'hybrid', preset: 'mapped', [knob.key]: value });
                await style('overhead', '0');
                await shot(tag, `${knob.label} · ${level} (${value})`);
            }
        }
    } else {
        summary.alpine = await page.evaluate(() => window.valleyLab.summary());
        await shot('alpine-lab', 'Alpine comparison · Game ground materials', false);
        await style('overhead', '0');
        await shot('alpine-hillshade', 'Alpine comparison · Hillshade');
        await style('overhead', '2');
        await shot('alpine-styles', 'Alpine regional style map');
    }
    if (errors.length) throw new Error(errors.join('\n'));
    await writeFile(join(out, 'pictures.json'), JSON.stringify({ pictures, summary }, null, 2));
} finally {
    await browser.close();
}
