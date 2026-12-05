import { createLabDevice } from '../neural_terrain_lab/gpu.js';
import { createValleySampler } from './sample.js';
import { createStudy } from './study.js';
import { createValleyFilters } from './filters.js';
import { makeValleyRenderer, STYLE_COLORS, STYLE_LABELS } from './render.js';
import { checkOverlap, shapeMetrics } from './measure.js';
import { KNOBS, METHODS, PRESETS } from './presets.js';
import { INPUT_FLOATS } from './guide.js';

const el = id => document.getElementById(id);
const sites = await fetch(new URL('./sites.json', import.meta.url)).then(res => res.json());
const options = (key, entries) => {
    for (const [id, label] of entries) el(key).add(new Option(label, id));
};
options('site', sites.map(site => [site.id, site.name]));
options('method', Object.entries(METHODS));
options('preset', Object.entries(PRESETS).map(([id, style]) => [id, style.name]));
el('method').value = 'hybrid';
const query = new URLSearchParams(location.search);
for (const name of ['site', 'method', 'parent', 'preset', 'camera', 'material', 'baseline', 'depth', 'steps']) {
    if (query.has(name) && Array.from(el(name).options).some(o => o.value === query.get(name))) el(name).value = query.get(name);
}
el('fine').checked = query.get('fine') === '1';

for (const knob of KNOBS) {
    const label = document.createElement('label');
    const top = document.createElement('span');
    top.append(knob.label);
    const output = document.createElement('output');
    output.id = `${knob.key}-value`;
    top.append(output);
    const input = document.createElement('input');
    Object.assign(input, { id: knob.key, type: 'range', min: knob.min, max: knob.max, step: '0.05' });
    const description = document.createElement('small');
    description.textContent = knob.description;
    label.append(top, input, description);
    el('knobs').append(label);
    input.addEventListener('input', () => { output.value = Number(input.value).toFixed(2); });
}
function selectStyle() {
    const preset = PRESETS[el('preset').value];
    for (const { key } of KNOBS) {
        el(key).value = preset[key];
        el(`${key}-value`).value = Number(el(key).value).toFixed(2);
    }
}
selectStyle();
const status = el('status'), runButton = el('run'), checkButton = el('measure');
const ms = n => n == null ? '—' : n < 1 ? `${n.toFixed(3)} ms` : `${n.toFixed(1)} ms`;
const metres = (n, digits = 1) => n == null ? '—' : `${n.toFixed(digits)} m`;
const percent = n => n == null ? '—' : `${Math.round(n * 100)}%`;

const view = { range: 1650, yaw: 0.6, eyeHeight: 1000, mapWidth: 4100, focus: [0,0,0], lift: 0 };
let study, regionKey, current, source, before, after, solve, sampler, busy = false;

function render() {
    if (!study || !source) return;
    const material = Number(el('material').value);
    const overhead = el('camera').value === 'overhead';
    const { spacing, size } = study;
    const middle = (size - 1) / 2;
    const px = Math.max(0, Math.min(size - 1, Math.round(middle + Math.sin(view.yaw) * view.range / spacing)));
    const py = Math.max(0, Math.min(size - 1, Math.round(middle + Math.cos(view.yaw) * view.range / spacing)));
    view.eyeHeight = Math.max(view.focus[1] + 175, source.runev.heights[py * size + px] + 105) + view.lift;
    const c = { ...view, material, overhead, water: el('water').checked, paths: el('paths').checked };
    before.render(c);
    after.render(c);
    if (material === 2) {
        el('legend').replaceChildren(...STYLE_LABELS.map((label, i) => {
            const item = document.createElement('span');
            item.className = 'legend-item';
            const dot = document.createElement('i');
            dot.style.background = `rgb(${STYLE_COLORS[i].map(v => Math.round(255 * v)).join(',')})`;
            item.append(dot, label);
            return item;
        }));
    } else el('legend').textContent = 'Drag to orbit · Scroll to zoom · E cycles filters · P cycles styles';
}

function placeCamera() {
    const { size, site, input, flow, spacing } = study;
    const center = (size ** 2 - 1) / 2;
    Object.assign(view, { yaw: site.yaw * Math.PI / 180, range: 1650, mapWidth: 4070, lift: 0,
        focus: [0, source.runev.heights[center] + 54, 0] });
    let best = 0;
    for (const reach of flow.paths) {
        const x = (reach.ax + reach.bx) * 0.5 - flow.offsetM;
        const z = (reach.ay + reach.by) * 0.5 - flow.offsetM;
        const i = Math.round((z + flow.offsetM - input.originM) / spacing) * size +
            Math.round((x + flow.offsetM - input.originM) / spacing);
        if (Math.abs(x) > 1050 || Math.abs(z) > 1050 || reach.q < 0.5 || input.values[i * INPUT_FLOATS + 3] < 0.6) continue;
        const score = Math.log1p(reach.q) * (0.65 + Math.min(0.45, reach.slope * 1.5))
            / (1 + Math.hypot(x, z) / 950);
        if (score <= best) continue;
        best = score;
        view.focus = [x, source.runev.heights[i] + 52, z];
        view.yaw = Math.atan2(reach.bx - reach.ax, reach.by - reach.ay) + 0.49;
        view.range = 1020;
    }
}

let framePending = false;
function renderSoon() {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => { framePending = false; render(); });
}
for (const canvas of [el('before'), el('after')]) {
    canvas.addEventListener('pointerdown', e => canvas.setPointerCapture(e.pointerId));
    canvas.addEventListener('pointermove', e => {
        if (!canvas.hasPointerCapture(e.pointerId)) return;
        view.yaw -= e.movementX * 0.008;
        view.lift = Math.max(-65, Math.min(1600, view.lift + e.movementY * 3));
        renderSoon();
    });
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        const scale = Math.exp(e.deltaY * 0.001);
        view.range = Math.max(230, Math.min(5700, view.range * scale));
        view.mapWidth = Math.max(400, Math.min(5000, view.mapWidth * scale));
        renderSoon();
    }, { passive: false });
}
new ResizeObserver(renderSoon).observe(el('before'));
for (const id of ['material', 'camera', 'water', 'paths']) el(id).addEventListener('change', render);
el('reset').addEventListener('click', () => { if (study && source) { placeCamera(); render(); } });
el('baseline').addEventListener('change', () => {
    if (!study || !source) return;
    before.set(study, source[el('baseline').value].heights);
    render();
});

function renderScores(rows) {
    el('scores').replaceChildren(...rows.map(([label, m]) => {
        const tr = document.createElement('tr');
        for (const [i, value] of [label, metres(m.relief[1]), metres(m.relief[2]), metres(m.depth),
            percent(m.lowerSideShare), metres(m.ringing, 3)].entries()) {
            const td = document.createElement(i === 0 ? 'th' : 'td');
            if (!i) td.scope = 'row';
            td.textContent = value;
            tr.append(td);
        }
        return tr;
    }));
}

const chooseParent = name => name === 'coarser' ? { rounds: 16, stride: 4 }
    : name === 'refined' ? { rounds: 16, fitBanks: true, refine: true }
        : name === 'irregular' ? { rounds: 16, fitBanks: true, irregular: true }
            : name === 'banks' ? { rounds: 16, fitBanks: true } : name === 'relaxed' ? { rounds: 16 } : { rounds: 0 };
async function compare() {
    if (busy) return;
    busy = true;
    runButton.disabled = true;
    checkButton.disabled = true;
    status.textContent = 'Preparing terrain';
    el('tile-time').textContent = '';
    el('tile-report').textContent = '';
    try {
        const site = sites.find(item => item.id === el('site').value);
        const parent = el('parent').value;
        const key = `${site.id}/${parent}`;
        if (key !== regionKey) {
            const loaded = await createStudy(sampler, site, text => { status.textContent = text; }, chooseParent(parent));
            const raw = await solve(loaded.input, { method: 'raw' });
            const runev = await solve(loaded.input, { method: 'runev' });
            source = { raw: { ...raw, metrics: shapeMetrics(loaded, raw.heights) },
                runev: { ...runev, metrics: shapeMetrics(loaded, runev.heights) } };
            regionKey = key;
            study = loaded;
            placeCamera();
        }
        const method = el('method').value;
        const cfg = {
            method, knobs: Object.fromEntries(KNOBS.map(({ key }) => [key, Number(el(key).value)])),
            depth: Number(el('depth').value), finest: el('fine').checked ? 0.34 : 0,
            steps: el('steps').value === 'auto' ? (method === 'droplets' ? 3 : 12) : Number(el('steps').value),
            seaLevel: study.seaLevel,
        };
        status.textContent = 'Solving terrain';
        const result = source[method] ?? await solve(study.input, cfg);
        const metrics = result.metrics ?? shapeMetrics(study, result.heights);
        const rows = [['Unfiltered', source.raw.metrics], ['RuneVision', source.runev.metrics]];
        if (!source[method]) rows.push([METHODS[method], metrics]);
        renderScores(rows);
        before.set(study, source[el('baseline').value].heights);
        after.set(study, result.heights);
        el('after-title').textContent = METHODS[method];
        el('after-caption').textContent = `${PRESETS[el('preset').value].name} · authored wet ground changed ${metres(metrics.wetMax, 3)}`;
        const t = study.times;
        el('timings').textContent = `Regional sampling ${ms(t.coarseSampleMs + t.fineSampleMs)}, routing ${ms(t.routeMs)}, guide projection ${ms(t.prepareMs)}. The ${study.size}² preview used ${result.passes} compute passes and ${ms(result.gpuMs)} of GPU time. Tile checks include the filter border.`;
        current = { cfg, result, metrics };
        render();
        window.valleyLab = {
            current, study, view, compare, render,
            summary: () => ({ timings: study.times, method: cfg.method, metrics, passes: result.passes }),
        };
        status.textContent = 'Comparison ready';
    } catch (error) {
        status.textContent = error.message;
        console.error(error);
    } finally {
        busy = false;
        checkButton.disabled = !current || current.result.passes === 0;
        runButton.disabled = false;
    }
}

checkButton.addEventListener('click', async () => {
    if (!current || busy) return;
    checkButton.disabled = true;
    try {
        const stat = await checkOverlap(solve, study.input, current.cfg);
        el('tile-report').textContent = `${stat.count.toLocaleString()} shared samples. Maximum seam ${metres(stat.max, 5)}. ${stat.tileSize}² with a ${stat.halo}-sample border. GPU ${ms(stat.gpuMs)}, upload and command encoding ${ms(stat.uploadAndEncodeMs)}, full lab call ${ms(stat.wallMs)}.`;
        el('tile-time').textContent = `${ms(stat.gpuMs)} / tile GPU`;
    } catch (error) {
        el('tile-report').textContent = error.message;
    } finally {
        checkButton.disabled = false;
    }
});

el('preset').addEventListener('change', selectStyle);
function cycle(key) {
    const s = el(key);
    s.selectedIndex = (s.selectedIndex + 1) % s.options.length;
    if (key === 'preset') selectStyle();
    void compare();
}
window.addEventListener('keydown', event => {
    if (busy || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
        ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(event.target.tagName)) return;
    if (event.code === 'KeyE') cycle('method');
    else if (event.code === 'KeyP') cycle('preset');
});

runButton.disabled = true;
checkButton.disabled = true;
try {
    const { device } = await createLabDevice();
    device.addEventListener('uncapturederror', event => console.error(event.error.message));
    [sampler, solve] = await Promise.all([createValleySampler(device), createValleyFilters(device)]);
    const viewport = await makeValleyRenderer(device, sampler.biome, sampler.radius);
    before = viewport(el('before'));
    after = viewport(el('after'));
    el('controls').addEventListener('submit', event => { event.preventDefault(); void compare(); });
    await compare();
} catch (error) {
    status.textContent = error.message;
    console.error(error);
}
