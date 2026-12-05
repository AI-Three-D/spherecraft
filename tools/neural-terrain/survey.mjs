import { launchTerrainLab, labUrl } from './browser.mjs';

const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    page.on('pageerror', e => console.error(e));
    await page.goto(new URL('probe.html', labUrl).href);
    console.log(JSON.stringify(await page.evaluate(async () => {
        const { createLabDevice, createPlanetSampler, patchDirections } = await import('/neural_terrain_lab/gpu.js');
        const { device, adapter } = await createLabDevice();
        const sampler = await createPlanetSampler(device);
        const directions = new Float32Array(320 * 81 * 4);
        const sites = [];
        for (let k = 0; k < 320; k++) {
            const lat = Math.asin(2 * (k + 0.5) / 320 - 1) * 180 / Math.PI;
            const lon = (137.507764 * k) % 360 - 180;
            sites.push({ lat: +lat.toFixed(3), lon: +lon.toFixed(3) });
            directions.set(patchDirections({ lat, lon, size: 9, spacing: 600 }, sampler.radius), k * 81 * 4);
        }
        const { heights } = await sampler.sample(directions);
        for (let k = 0; k < sites.length; k++) {
            const h = heights.subarray(k * 81, (k + 1) * 81);
            sites[k].relief = Math.round(Math.max(...h) - Math.min(...h));
            sites[k].mean = Math.round(h.reduce((sum, value) => sum + value) / h.length);
            sites[k].land = h.filter(value => value > sampler.seaLevel).length;
        }
        return { adapter, seaLevel: sampler.seaLevel, radius: sampler.radius, sites };
    }), null, 2));
} finally {
    await browser.close();
}
