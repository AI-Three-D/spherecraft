import { createAtlasDecoder } from './atlas.js';
import { createLabDevice, createPlanetSampler, patchDirections } from './gpu.js';
import { HALO_SIZE, VALIDATION_SITES } from './sites.js';
import { drawMap, terrainViewport } from './view.js';

const el = id => document.getElementById(id);
const methods = {
    cubic128: '128 m cubic',
    cubic64: '64 m cubic',
    learned: '128 m anchors + neural codes',
    upsampled64: '64 m anchors + neural interpolation',
};
const get = async name => {
    const response = await fetch(new URL(`./detail/${name}.json`, import.meta.url));
    if (!response.ok) throw new Error(`The cached terrain file ${name} is unavailable.`);
    return response.json();
};
const fmt = (n, digits = 2) => n == null ? '—' : n.toFixed(digits);
const ms = n => n == null ? '—' : `${fmt(n, n < 1 ? 3 : 1)} ms`;
const percent = n => n == null ? '—' : `${Math.round(100 * n)}%`;
function renderRows(target, rows) {
    target.replaceChildren(...rows.map(values => {
        const tr = document.createElement('tr');
        values.forEach((value, i) => {
            const td = document.createElement(i ? 'td' : 'th');
            if (!i) td.scope = 'row';
            td.textContent = value;
            tr.append(td);
        });
        return tr;
    }));
}

const siteControl = el('site');
for (const [i, site] of VALIDATION_SITES.entries()) siteControl.add(new Option(site.name, i));
const query = new URLSearchParams(location.search);
const requested = Number(query.get('site') ?? 1);
if (VALIDATION_SITES[requested]) siteControl.value = String(requested);
if (query.get('source') === 'runevision') el('source').value = 'runevision';

const panels = Object.fromEntries(['coarse', 'reference', 'neural'].map(key => {
    const terrain = el(key).querySelector('.terrain'), map = el(key).querySelector('.map');
    return [key, { terrain, map, viewport: terrainViewport(terrain) }];
}));
const camera = { yaw: 0, pitch: 0.58, zoom: 2.63, focus: 0, snowLine: 1610, sun: -1.95, waterOn: true };
let current;

function render(rebuild = false) {
    if (!current) return;
    const { atlas, reference, results } = current;
    const mode = el('mode').value;
    camera.waterOn = el('water').checked;
    for (const [key, panel] of Object.entries(panels)) {
        const layer = key === 'reference' ? reference : results[key === 'coarse' ? 'cubic64' : el('decoder').value].layer;
        panel.terrain.hidden = mode !== 'terrain';
        panel.map.hidden = mode === 'terrain';
        if (rebuild) panel.viewport.setTerrain(layer, atlas.size, HALO_SIZE, atlas.spacing);
        if (mode === 'terrain') panel.viewport.render(camera);
        else drawMap(panel.map, layer, reference.height, atlas.size, HALO_SIZE, mode, camera.waterOn && mode !== 'change',
            null, mode === 'change' ? 2 : 100);
    }
    el('legend').textContent = ({
        terrain: 'Drag to orbit · Scroll to zoom',
        drainage: 'Cyan marks routed channels and retained water',
        change: 'Orange marks lower terrain · Green marks higher terrain · Saturated at ±2 m',
    })[mode];
    const right = el('decoder').value;
    el('coarse-time').textContent = ms(current.timings.cubic64.gpuMs);
    el('neural-time').textContent = ms(current.timings[right].gpuMs);
    el('coarse-error').textContent = `${fmt(results.cubic64.scores.mae)} m mean height error`;
    el('neural-error').textContent = `${fmt(results[right].scores.mae)} m mean height error`;
}
function resetView() {
    if (!current) return;
    camera.yaw = current.site.bearing * Math.PI / 180;
    camera.pitch = 0.58;
    camera.zoom = 2.63;
    render();
}
el('orbit').addEventListener('click', resetView);
el('decoder').addEventListener('change', () => render(true));
el('mode').addEventListener('change', () => render());
el('water').addEventListener('change', () => render());
let pending = false;
function requestRender() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; render(); });
}
for (const { terrain } of Object.values(panels)) {
    terrain.addEventListener('pointerdown', event => terrain.setPointerCapture(event.pointerId));
    terrain.addEventListener('pointermove', event => {
        if (!terrain.hasPointerCapture(event.pointerId)) return;
        camera.yaw -= event.movementX * 0.009;
        camera.pitch = Math.max(0.18, Math.min(1.5, camera.pitch + event.movementY * 0.008));
        requestRender();
    });
    terrain.addEventListener('wheel', event => {
        event.preventDefault();
        camera.zoom = Math.max(1.2, Math.min(8, camera.zoom * Math.exp(-event.deltaY * 0.0012)));
        requestRender();
    }, { passive: false });
}
new ResizeObserver(requestRender).observe(el('reference'));

async function assess(data) {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    try {
        return await new Promise((resolve, reject) => {
            worker.onmessage = ({ data: reply }) => reply.error ? reject(new Error(reply.error)) : resolve(reply);
            worker.onerror = event => reject(new Error(event.message));
            worker.postMessage({ ...data, type: 'compareAtlas', id: 1 });
        });
    } finally {
        worker.terminate();
    }
}

function statistics(timing) {
    const sorted = timing.sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

async function produceGpuOutput(device, atlas, decoder, encoding, method) {
    const output = device.createBuffer({ size: atlas.size ** 2 * 4, usage: GPUBufferUsage.STORAGE });
    const submit = async prepared => {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        prepared.encode(pass, output);
        pass.end();
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();
    };
    const cold = [], resident = [];
    let result, bytes;
    try {
        for (let i = 0; i < 5; i++) {
            const start = performance.now();
            const prepared = decoder.prepare(encoding, method);
            try {
                await submit(prepared);
                if (i) cold.push(performance.now() - start);
                if (i !== 4) continue;
                bytes = prepared.bytes;
                for (let j = 0; j < 5; j++) {
                    const t = performance.now();
                    await submit(prepared);
                    resident.push(performance.now() - t);
                }
                result = await prepared.read(40);
            } finally {
                prepared.destroy();
            }
        }
        return { ...result, bytes, coldMs: statistics(cold), residentMs: statistics(resident) };
    } finally {
        output.destroy();
    }
}

async function compare({ atlas, decoder, sampler, device }, index, source, profile = true) {
    const file = await get(`site-${index}`);
    const site = VALIDATION_SITES[index] ?? file.site;
    if (site.lat !== file.site.lat || site.lon !== file.site.lon) throw new Error('Cached region coordinates do not match.');
    const data = file.encodings[source];
    const timings = {}, predictions = {};
    for (const name of Object.keys(methods)) {
        if (profile) {
            const { heights, ...stats } = await produceGpuOutput(device, atlas, decoder, data, name);
            timings[name] = stats;
            predictions[name] = heights;
        } else {
            const prepared = decoder.prepare(data, name);
            try {
                predictions[name] = (await prepared.read()).heights;
            } finally {
                prepared.destroy();
            }
        }
    }
    const { size, spacing, seaLevel, age } = atlas;
    const directions = patchDirections({ ...site, size, spacing }, sampler.radius);
    const isTeacher = source === 'teacher';
    const baseline = profile || !isTeacher
        ? await sampler.sample(directions, { baseline: true, repeats: profile ? 24 : 1 }) : null;
    const reference = isTeacher ? await sampler.sample(directions) : baseline;
    const checked = await assess({
        size, spacing, seaLevel, age, halo: HALO_SIZE, source: reference.heights, sourceIsProto: isTeacher, predictions,
    });
    return { ...checked, atlas, site, timings, baselineMs: baseline?.gpuMs, source };
}

function show(current) {
    const { atlas, reference, results, timings, baselineMs, source } = current;
    const focus = reference.height.slice().sort();
    camera.focus = Math.max(atlas.seaLevel, focus[Math.floor(focus.length * 0.47)]);
    camera.snowLine = Math.max(1440, focus[Math.floor(focus.length * 0.69)]);
    el('reference-name').textContent = source === 'teacher' ? 'Erosion teacher' : 'Full RuneVision height';
    renderRows(el('scores'), Object.keys(methods).map(method => {
        const stats = timings[method], s = results[method].scores;
        return [methods[method], stats.bytes.toLocaleString(), ms(stats.gpuMs), `${fmt(s.mae)} m`,
            fmt(s.slopeError, 4), percent(s.riverF1), percent(s.lakeIoU)];
    }));
    const cache = timings.learned, plain = timings.cubic64;
    el('runtime').textContent = `Full RuneVision height dispatch ${ms(baselineMs)}. Neural codes take ${ms(cache.coldMs)} for local unpack, upload and first GPU completion and ${ms(cache.residentMs)} for resident submission and completion. The cubic cache takes ${ms(plain.coldMs)} and ${ms(plain.residentMs)} respectively. These wall times start with the regional bytes in memory. Both cache paths use zero terrain noise calls and zero runtime drainage inputs. Water overlays are evaluated separately.`;
    resetView();
    render(true);
}

const button = el('run');
button.disabled = true;
try {
    const [{ device }, atlas] = await Promise.all([createLabDevice(), get('decoder')]);
    const [decoder, sampler] = await Promise.all([createAtlasDecoder(device, atlas), createPlanetSampler(device)]);
    const showTrial = (name, bytes, row) => [
        name, bytes.toLocaleString(), `${fmt(row.mae, 3)} m`, fmt(row.slope, 3), `${fmt(row.p95, 3)} m`,
    ];
    const bytes64 = ((atlas.size + 1) / 2) ** 2 * 2 + 8;
    renderRows(el('architectures'), [
        showTrial('64 m cubic', bytes64, atlas.devBaselines['2']),
        ...atlas.architectures.map(row => showTrial(row.name, row.bytes, row)),
        ...atlas.upsampler.development.map(row => showTrial(`Neural interpolation · ${row.width} units`, bytes64, row)),
    ]);
    el('split').textContent = `Shared decoders fit ${atlas.trainingRegions} regions. These ${atlas.developmentRegions} separate regions were used to select the topology by height error plus 0.35 × slope error, within ${Math.round(atlas.budget / 1024)} KiB per region. The residual decoder selected was ${atlas.chosen}. The region menu uses the final holdout set.`;
    const args = { atlas, decoder, sampler, device };
    const run = async () => {
        button.disabled = true;
        el('status').textContent = 'Decoding and checking the reference…';
        try {
            current = await compare(args, Number(siteControl.value), el('source').value);
            show(current);
            window.terrainDetailLab = current;
            el('status').textContent = 'Comparison ready';
        } catch (error) {
            el('status').textContent = error.message;
            console.error(error);
        } finally {
            button.disabled = false;
        }
    };
    window.terrainDetailBench = async () => {
        const file = await get('site-1');
        const results = {};
        for (const row of atlas.architectures) {
            const candidate = await createAtlasDecoder(device, atlas, row.name);
            try {
                const pack = { ...file.encodings.teacher, ...file.encodings.ablation[row.name] };
                const { heights: _, ...stats } = await produceGpuOutput(device, atlas, candidate, pack, 'learned');
                results[row.name] = stats;
            } finally {
                candidate.destroy();
            }
        }
        return results;
    };
    window.terrainDetailEvaluate = async () => {
        const rows = [];
        for (const { site, target } of atlas.holdout) {
            const { results } = await compare(args, site, target, false);
            rows.push({ site, target, scores: Object.fromEntries(Object.entries(results).map(([name, result]) => [name, result.scores])) });
        }
        return rows;
    };
    el('detailControls').addEventListener('submit', event => { event.preventDefault(); void run(); });
    await run();
} catch (error) {
    el('status').textContent = error.message;
    console.error(error);
}
