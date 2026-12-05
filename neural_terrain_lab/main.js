import { createLabDevice, createPlanetSampler, patchDirections } from './gpu.js';
import { DEFAULT_AGE, MAX_STEP_MYR, MODEL_SPACING } from './landscape.js';
import { createStudent } from './model.js';
import { PATCH_SIZE, HALO_SIZE, VALIDATION_SITES } from './sites.js';
import { drawMap, terrainViewport } from './view.js';

const byId = id => document.getElementById(id);
const siteControl = byId('site'), ageControl = byId('age'), stepsControl = byId('steps');
const modeControl = byId('mode'), waterControl = byId('water'), baselineControl = byId('baselineMode');
const run = byId('run'), cancel = byId('cancel'), status = byId('status');
for (const [i, site] of VALIDATION_SITES.entries()) siteControl.add(new Option(site.name, i));
siteControl.add(new Option('Custom coordinates', 'custom'));
const search = new URLSearchParams(location.search);
const selected = Number(search.get('site') ?? 1);
if (Number.isInteger(selected) && selected >= 0 && selected < VALIDATION_SITES.length) siteControl.value = String(selected);
const initialAge = search.get('age');
if (Array.from(ageControl.options).some(option => option.value === initialAge)) ageControl.value = initialAge;
siteControl.addEventListener('change', () => {
    for (const element of document.querySelectorAll('.coordinate')) element.hidden = siteControl.value !== 'custom';
});

const panels = Object.fromEntries(['baseline', 'teacher', 'student'].map(key => {
    const section = byId(key), terrain = section.querySelector('.terrain'), map = section.querySelector('.map');
    return [key, { terrain, map, viewport: terrainViewport(terrain) }];
}));
const camera = { yaw: 0, pitch: 0.58, zoom: 2.23, focus: 0, snowLine: 1610, sun: -1.95, waterOn: true };
let current, controller, messageId = 0, busy = false;

const ms = value => value == null ? '—' : value < 1 ? `${value.toFixed(3)} ms` : `${value.toFixed(1)} ms`;
const pct = value => value == null ? '—' : `${Math.round(value * 100)}%`;
const metres = value => value == null ? '—' : `${value.toFixed(1)} m`;
const volume = value => `${(value / 1e6).toFixed(2)} million m³`;

function resetView() {
    camera.yaw = (current?.site.bearing ?? 30) * Math.PI / 180;
    camera.pitch = 0.58;
    camera.zoom = 2.63;
    refreshViews();
}

function refreshViews(rebuild = false) {
    if (!current) return;
    camera.waterOn = waterControl.checked;
    const mode = modeControl.value;
    const baseline = baselineControl.value;
    const { result, guide } = current;
    for (const [key, panel] of Object.entries(panels)) {
        const layer = result[key === 'baseline' ? baseline : key];
        panel.terrain.hidden = mode !== 'terrain';
        panel.map.hidden = mode === 'terrain';
        if (rebuild) panel.viewport.setTerrain(layer, PATCH_SIZE, HALO_SIZE, MODEL_SPACING);
        if (mode === 'terrain') {
            panel.viewport.render(camera);
        } else {
            const mask = mode === 'guide' ? (key === 'student' ? guide.learned : key === 'baseline' ? guide.proto : null) : null;
            drawMap(panel.map, layer, result.proto.height, PATCH_SIZE, HALO_SIZE, mode, camera.waterOn, mask);
        }
    }
    byId('legend').textContent = ({
        terrain: 'Drag to orbit · Scroll to zoom',
        drainage: 'Cyan marks routed channels and retained water',
        change: 'Orange marks erosion · Green marks deposition · Saturated at ±100 m',
        guide: 'Amber marks candidate cells · Cyan marks routed water',
    })[mode];
}

let renderPending = false;
function requestRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => { renderPending = false; refreshViews(); });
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
new ResizeObserver(requestRender).observe(byId('teacher'));
byId('orbit').addEventListener('click', resetView);
modeControl.addEventListener('change', () => refreshViews());
waterControl.addEventListener('change', () => refreshViews());
baselineControl.addEventListener('change', () => { updateStats(); refreshViews(true); });

function updateStats() {
    if (!current) return;
    const { scores, result, guide, sediment, timing } = current;
    const baseline = baselineControl.value;
    byId('baseline-time').textContent = ms(baseline === 'proto' ? timing.protoGpu : timing.baselineGpu);
    byId('teacher-time').textContent = ms(timing.teacher);
    byId('student-time').textContent = ms(timing.inferenceGpu);
    byId('baseline-caption').textContent = baseline === 'proto' ? 'Shared source terrain' : 'Current procedural filter';
    byId('baseline-error').textContent = metres(scores[baseline].mae);
    const basins = result.teacher.basins.length;
    byId('teacher-error').textContent = `${basins} ${basins === 1 ? 'basin' : 'basins'} in sampled region`;
    byId('student-error').textContent = metres(scores.student.mae);
    const row = (name, score) => {
        const tr = document.createElement('tr');
        for (const [index, value] of [name, metres(score.mae), score.slopeError?.toFixed(3) ?? '—', pct(score.riverF1), pct(score.lakeIoU)].entries()) {
            const td = document.createElement(index === 0 ? 'th' : 'td');
            if (index === 0) td.scope = 'row';
            td.textContent = value;
            tr.append(td);
        }
        return tr;
    };
    byId('scores').replaceChildren(row('Proto-planet', scores.proto), row('RuneVision', scores.baseline),
        row('Neural erosion', scores.student), row('Neural erosion vs. RuneVision', scores.towardsRuneVision));
    byId('guideStats').textContent = `In the highest-ranked 10% of land cells, the learned guide finds ${pct(guide.scores.learned)} of the teacher’s river cells. Proto discharge finds ${pct(guide.scores.proto)} at the same budget.`;
    byId('timing').textContent = `GPU dispatch averages for ${(PATCH_SIZE ** 2).toLocaleString()} samples. Proto ${ms(timing.protoGpu)}, RuneVision ${ms(timing.baselineGpu)}, neural inference ${ms(timing.inferenceGpu)}. Runtime CPU preparation ${ms(timing.prep)} (grid ${ms(timing.grid)}, drainage ${ms(timing.drainage)}, descriptors ${ms(timing.descriptors)}). Inference with upload and readback ${ms(timing.inferenceWall)}, routing the resulting height ${ms(timing.routing)}.`;
    byId('sediment').textContent = `Teacher sediment budget. Incised ${volume(sediment.erodedM3)}, deposited ${volume(sediment.depositedM3)}, exported ${volume(sediment.exportedM3)}.`;
}

function askWorker(target, signal, data, progress) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const id = ++messageId;
        const onAbort = () => reject(signal.reason);
        const finish = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
        target.onmessage = ({ data: reply }) => {
            if (reply.id !== id) return;
            if (reply.progress != null) { progress?.(reply.progress); return; }
            finish();
            if (reply.error) reject(new Error(reply.error));
            else resolve(reply);
        };
        target.onerror = event => {
            finish();
            reject(new Error(event.message));
        };
        target.postMessage({ id, ...data });
    });
}

let generation = 0;
cancel.addEventListener('click', () => {
    generation++;
    controller?.abort();
    controller = null;
    busy = false;
    run.disabled = false;
    cancel.hidden = true;
    status.textContent = 'Comparison cancelled.';
});

async function runComparison(sampler, infer) {
    if (busy) return;
    const token = ++generation;
    const site = siteControl.value === 'custom'
        ? { lat: Number(byId('latitude').value), lon: Number(byId('longitude').value), bearing: 30 }
        : VALIDATION_SITES[Number(siteControl.value)];
    const age = Number(ageControl.value || DEFAULT_AGE);
    const steps = stepsControl.value ? Number(stepsControl.value) : Math.max(1, Math.ceil(age / MAX_STEP_MYR));
    busy = true;
    run.disabled = true;
    cancel.hidden = false;
    status.textContent = 'Sampling production terrain…';
    const activeController = new AbortController();
    controller = activeController;
    const activeWorker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    try {
        const size = PATCH_SIZE, spacing = MODEL_SPACING;
        const directions = patchDirections({ ...site, size, spacing }, sampler.radius);
        const proto = await sampler.sample(directions, { repeats: 12 });
        if (token !== generation) return;
        const baseline = await sampler.sample(directions, { baseline: true, repeats: 12 });
        if (token !== generation) return;
        const seaLevel = sampler.seaLevel;
        status.textContent = 'Evolving terrain…';
        const work = await askWorker(activeWorker, activeController.signal, {
            type: 'simulate', size, spacing, seaLevel, proto: proto.heights, baseline: baseline.heights, age, steps, halo: HALO_SIZE,
        }, progress => { status.textContent = `Evolving terrain · ${pct(progress)}`; });
        if (token !== generation) return;
        status.textContent = 'Running inference and checking drainage…';
        const first = performance.now();
        const learned = await infer(proto.heights, work.features);
        const inferenceWall = performance.now() - first;
        const timed = await infer(proto.heights, work.features, 24);
        if (token !== generation) return;
        const comparison = await askWorker(activeWorker, activeController.signal,
            { type: 'evaluate', height: learned.heights, riverScore: learned.riverScore });
        if (token !== generation) return;
        current = {
            ...comparison, site, seaLevel, sediment: work.sediment, result: { ...work.result, student: comparison.student },
            timing: { protoGpu: proto.gpuMs, baselineGpu: baseline.gpuMs, inferenceGpu: timed.gpuMs,
                teacher: work.teacherMs, prep: work.prepMs, grid: work.gridMs, drainage: work.drainageMs,
                descriptors: work.descriptorMs, inferenceWall, routing: comparison.routingMs },
        };
        const visible = [];
        for (let y = HALO_SIZE; y < size - HALO_SIZE; y++) {
            for (let x = HALO_SIZE; x < size - HALO_SIZE; x++) visible.push(proto.heights[y * size + x]);
        }
        visible.sort((a, b) => a - b);
        camera.focus = Math.max(seaLevel, visible[Math.floor(visible.length * 0.48)]);
        camera.snowLine = Math.max(1440, visible[Math.floor(visible.length * 0.69)]);
        byId('location').textContent = `${site.lat.toFixed(3)}°, ${site.lon.toFixed(3)}° · ${steps.toLocaleString()} teacher steps`;
        resetView();
        refreshViews(true);
        updateStats();
        status.textContent = age > 0 ? 'Comparison ready' : 'Zero years of erosion';
        window.neuralTerrainLab = current;
    } catch (error) {
        if (token === generation) {
            status.textContent = error.message;
            console.error(error);
        }
    } finally {
        activeWorker.terminate();
        if (token === generation) {
            controller = null;
            busy = false;
            run.disabled = false;
            cancel.hidden = true;
        }
    }
}

run.disabled = true;
try {
    const { device } = await createLabDevice();
    const weights = await fetch(new URL('./model-v3.json', import.meta.url));
    if (!weights.ok) throw new Error('The trained model is unavailable.');
    const [sampler, infer] = await Promise.all([createPlanetSampler(device), createStudent(device, await weights.json())]);
    byId('controls').addEventListener('submit', event => {
        event.preventDefault();
        void runComparison(sampler, infer);
    });
    await runComparison(sampler, infer);
} catch (error) {
    status.textContent = error.message;
    console.error(error);
}
