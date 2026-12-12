import { WebGPUBackend } from '../core/renderer/backend/webgpuBackend.js';
import { TileAddress } from '../core/world/quadtree/tileAddress.js';
import { OUTPUT_PRESETS } from '../core/world/quadtree/terrainOutputs.js';
import { buildPanel } from '../cloud_lab/labPanel.js';
import { createWorld, TilePool, TileStreamer, readHeights, destroyTextures } from './tileSource.js';
import { PatchTree } from './patchTree.js';
import { holeAt, HOLE_SHAPES } from './hole.js';
import { HoleIndexBuilder } from './holeIndex.js';
import { LabTerrainRenderer } from './terrainDraw.js';
import { SHADE_MODES, OVERLAY } from './labTerrain.wgsl.js';
import { FlyCamera } from './flyCamera.js';
import { GpuProfiler } from './gpuProfiler.js';
import { ProfilePanel } from './profilePanel.js';

const params = new URLSearchParams(location.search);
const num = (key, fallback) => (params.has(key) && Number.isFinite(Number(params.get(key))) ? Number(params.get(key)) : fallback);

const canvas = document.querySelector('canvas');
const status = document.querySelector('#status');
const hud = document.querySelector('#hud');

// ── Cube-face maths (the planet is centred at the origin) ───────────────

function cubePoint(face, u, v) {
    const s = u * 2 - 1, t = v * 2 - 1;
    return [[1, t, -s], [-1, t, s], [s, 1, -t], [s, -1, t], [s, t, 1], [-s, t, -1]][face];
}
/** Face UV of a direction, projected onto `face` (valid on that face's side of the planet). */
function faceUV(face, p) {
    const [x, y, z] = p;
    const st = [[-z / x, y / x], [z / -x, y / -x], [x / y, -z / y], [x / -y, z / -y], [x / z, y / z], [-x / -z, y / -z]][face];
    return [(st[0] + 1) / 2, (st[1] + 1) / 2];
}
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// ── Settings (every control writes these) ───────────────────────────────

const S = {
    hole: { enabled: params.get('hole') !== '0', shape: Math.max(0, HOLE_SHAPES.indexOf(params.get('shape') ?? 'blob')), sizeX: num('holeX', 96), sizeY: num('holeY', 64), lattice: num('lattice', 8), seed: num('seed', 3), equalDepth: params.get('equalDepth') !== '0', ghost: false },
    lod: { threshold: 512, heightSource: 1, freeze: false, quantize: 4 },
    gen: { maxInFlight: num('inflight', 4) },
    view: { mode: 0, wire: false, tileEdges: true, lattice: false, rim: true, region: true, cull: 0, markUnderside: true, sunElevation: 32, sunAzimuth: 135, exposure: 1.0, fog: 0.00003, pixelRatio: num('dpr', 1), fov: 75 },
};
const LATTICES = [1, 2, 4, 8, 16, 32];

// ── Start-up ────────────────────────────────────────────────────────────

const backend = new WebGPUBackend(canvas, { optionalFeatures: ['timestamp-query'] });
let device, world, profiler, pool, streamer, tree, holeBuilder, renderer, camera, panel, perf;
let hole = null, holeCentre = null, selection = null, frame = 0, renderingPaused = false, depthTexture = null;
const lab = { ready: false };
window.carveLab = lab;

function fail(error) {
    status.textContent = `Failed: ${error?.message ?? error}`;
    status.classList.add('error');
    console.error(error);
    lab.error = String(error?.message ?? error);
}

/**
 * Pick a mountain side: in two large tiles the texel with the most relief
 * around it (land preferred), then, in the patch's own tile, the spot nearest
 * the patch centre whose slope is closest to `slopeDeg`.
 */
async function findSite(face, u, v, { rootDepth = num('patchDepth', 7), slopeDeg = num('slope', 32) } = {}) {
    const size = world.tileSize;
    const sample = async (depth) => {
        const address = TileAddress.fromFaceUV(face, Math.min(u, 1 - 1e-9), Math.min(v, 1 - 1e-9), depth);
        const textures = await world.tileGenerator.generateTile(address, null, ['height']);
        const heights = await readHeights(device, textures.height._gpuTexture.texture, size);
        destroyTextures(textures);
        return { address, heights, at: (i, j) => heights[j * size + i] * world.heightScale };
    };
    const choose = ({ address }, i, j) => {
        const g = 2 ** address.depth;
        u = (address.x + i / (size - 1)) / g;
        v = (address.y + j / (size - 1)) / g;
    };
    for (const depth of [2, 5]) {
        const t = await sample(depth);
        let best = -Infinity, bi = size >> 1, bj = size >> 1;
        for (let j = 3; j < size - 3; j++) {
            for (let i = 3; i < size - 3; i++) {
                let lo = Infinity, hi = -Infinity;
                for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) {
                    const x = t.at(i + di, j + dj);
                    lo = Math.min(lo, x); hi = Math.max(hi, x);
                }
                const score = (hi - lo) * (t.at(i, j) > 10 ? 1 : 0.05);
                if (score > best) { best = score; bi = i; bj = j; }
            }
        }
        choose(t, bi, bj);
    }
    const t = await sample(rootDepth);
    const texelM = world.faceSizeM / 2 ** rootDepth / (size - 1);
    const target = Math.tan(slopeDeg * Math.PI / 180);
    let best = -Infinity, bi = size >> 1, bj = size >> 1;
    for (let j = size * 0.3 | 0; j < size * 0.7; j++) {
        for (let i = size * 0.3 | 0; i < size * 0.7; i++) {
            const tan = Math.hypot(t.at(i + 1, j) - t.at(i - 1, j), t.at(i, j + 1) - t.at(i, j - 1)) / (2 * texelM);
            const centre = Math.hypot(i - size / 2, j - size / 2) / size;
            const score = (t.at(i, j) > 10 ? 0 : -10) - Math.abs(tan - target) - centre * 0.5;
            if (score > best) { best = score; bi = i; bj = j; }
        }
    }
    choose(t, bi, bj);
    return { face, u, v, heightM: t.at(bi, bj) };
}

async function start() {
    status.textContent = 'Starting WebGPU…';
    await backend.initialize();
    device = backend.device;
    device.addEventListener('uncapturederror', (event) => fail(event.error));
    profiler = new GpuProfiler(device);
    status.textContent = 'Building the terrain generator…';
    world = await createWorld(device);

    const face = num('face', 4);
    status.textContent = 'Looking for a mountain side…';
    const site = params.has('u') && params.has('v') && params.get('search') === '0'
        ? { face, u: num('u', 0.5), v: num('v', 0.5), heightM: 0 }
        : await findSite(face, num('u', 0.53), num('v', 0.47));
    await buildPatch(site);

    const context = backend.context;
    const format = backend.format;
    perf = new ProfilePanel(document.querySelector('#perf'), { profiler, streamer });
    perf.buttons.reset.addEventListener('click', () => { profiler.reset(); streamer.telemetry = []; });
    perf.buttons.bench.addEventListener('click', () => benchGeneration().catch(fail));
    perf.buttons.benchHole.addEventListener('click', () => benchHoleIndex().catch(fail));
    perf.buttons.copy.addEventListener('click', () => navigator.clipboard?.writeText(JSON.stringify(lab.lastResult ?? null, null, 2)));
    buildControls();
    status.textContent = 'Drag to look · WASD fly · E/Space up · Q/C down · Shift fast · Alt slow · wheel speed · 1–5 views · H hide UI';

    let previous = performance.now();
    function tick(now) {
        if (lab.stopped) return;
        try {
            const cpuStart = performance.now();
            const interval = now - previous;
            const dt = Math.min(Math.max(interval / 1000, 0), 0.1);
            previous = now;
            if (!renderingPaused) renderFrame(context, format, dt);
            perf.frame(interval, performance.now() - cpuStart);
            requestAnimationFrame(tick);
        } catch (error) { fail(error); }
    }
    requestAnimationFrame(tick);
    lab.ready = true;
}

async function buildPatch(site) {
    lab.site = site;
    const rootDepth = num('patchDepth', 7);
    const g = 2 ** rootDepth;
    const root = { x: Math.min(g - 1, Math.floor(site.u * g)), y: Math.min(g - 1, Math.floor(site.v * g)) };
    tree = new PatchTree({ face: site.face, rootDepth, rootX: root.x, rootY: root.y, maxDepth: world.maxDepth, faceSizeM: world.faceSizeM, segments: world.tileSize });
    if (!pool) {
        pool = new TilePool(device, { tileSize: world.tileSize, formats: world.formats, layers: num('layers', 512) });
        holeBuilder = new HoleIndexBuilder(device, { segments: world.tileSize });
        renderer = new LabTerrainRenderer(device, backend.format, { pool, holeBuilder, segments: world.tileSize });
        camera = new FlyCamera(canvas, { fovDeg: S.view.fov });
        camera.radius = world.radius;
        camera.groundHeightAt = (p) => {
            const f = toFine(p);
            return f ? streamer.heightAt(tree, f.x, f.y) : null;
        };
    }
    if (streamer) streamer.reset();
    else streamer = new TileStreamer({ device, world, pool, face: site.face, maxInFlight: S.gen.maxInFlight });
    streamer.face = site.face;
    holeCentre = { x: site.u * tree.fineGrid, y: site.v * tree.fineGrid };
    rebuildHole();
    goTo('overview').catch(fail);
}

/** A planet-centred position to fine units on the patch face, or null off the patch's side. */
function toFine(p) {
    const n = norm(p);
    const axis = norm(cubePoint(tree.face, 0.5, 0.5));
    if (n[0] * axis[0] + n[1] * axis[1] + n[2] * axis[2] < 0.5) return null;
    const [u, v] = faceUV(tree.face, n);
    return { x: u * tree.fineGrid, y: v * tree.fineGrid };
}

/** Surface point (planet-centred metres) at a fine-unit position and height. */
function surfacePoint(x, y, h) {
    const d = norm(cubePoint(tree.face, x / tree.fineGrid, y / tree.fineGrid));
    const r = world.radius + h;
    return [d[0] * r, d[1] * r, d[2] * r];
}

function groundAt(x, y, fallback = 0) { return streamer.heightAt(tree, x, y) ?? fallback; }

function rebuildHole() {
    if (!S.hole.enabled) { hole = null; holeBuilder.setHole(null); return; }
    const latticeMeters = S.hole.lattice;
    hole = holeAt({
        shape: HOLE_SHAPES[S.hole.shape], sizeXm: S.hole.sizeX, sizeYm: S.hole.sizeY, latticeMeters,
        fineMeters: tree.fineMeters, cx: holeCentre.x, cy: holeCentre.y, seed: S.hole.seed,
    });
    if (!tree.holeInside(hole)) {
        perf?.showMessage('The hole does not fit inside the patch; move it or make it smaller.');
    }
    if (!holeBuilder.setHole(hole)) {
        perf?.showMessage(`The hole needs ${hole.width * hole.height} lattice cells; the lab holds ${holeBuilder.maxMaskCells}.`);
        hole = null;
    }
}

// ── Views ───────────────────────────────────────────────────────────────

const VIEWS = {
    overview: { key: '1', label: 'Overview', back: 700, up: 450 },
    rim: { key: '2', label: 'Rim', back: 0.62, up: 14, relative: true },
    grazing: { key: '3', label: 'Grazing', back: 1.6, up: 4, relative: true },
    above: { key: '4', label: 'Straight down', back: 0.02, up: 160 },
    below: { key: '5', label: 'From below', back: 0.05, up: -60 },
};

function placeCamera(view) {
    const c = holeCentre;
    const h = groundAt(c.x, c.y, lab.site?.heightM ?? 0);
    const sizeFine = Math.max(S.hole.sizeX, S.hole.sizeY) / tree.fineMeters;
    // Look along the patch's x axis from the south-west of the hole.
    const backFine = view.relative ? view.back * sizeFine : view.back / tree.fineMeters;
    const from = { x: c.x - backFine * 0.8, y: c.y - backFine * 0.6 };
    const eyeH = (view.up < 0 ? h : Math.max(h, groundAt(from.x, from.y, h))) + view.up;
    camera.lookAt(surfacePoint(from.x, from.y, eyeH), surfacePoint(c.x, c.y, h));
    return camera.pose();
}

/**
 * Fly to a view of the hole. Heights come from tiles read back so far: the
 * camera is placed once coarse heights exist and placed again as finer tiles
 * arrive, unless it has been moved in between.
 */
async function goTo(name) {
    const view = VIEWS[name];
    if (!view) throw new Error(`unknown view ${name}; one of ${Object.keys(VIEWS).join(', ')}`);
    status.textContent = view.label;
    const token = (goTo.token = (goTo.token ?? 0) + 1);
    const known = () => streamer.heightAt(tree, holeCentre.x, holeCentre.y) != null;
    for (let i = 0; i < 200 && !known(); i++) await wait(50);
    if (token !== goTo.token) return;
    let pose = placeCamera(view);
    for (let i = 0; i < 4; i++) {
        await lab.settle({ timeoutMs: 8000, quietFrames: 4 });
        const moved = camera.pose().position.some((v, k) => v !== pose.position[k]);
        if (token !== goTo.token || moved) return;
        pose = placeCamera(view);
    }
}

/** March the view ray to the ground (CPU heights); returns a fine-unit point or null. */
function viewTarget() {
    let prev = 0;
    const above = (t) => {
        const p = camera.position.map((v, i) => v + camera.forward[i] * t);
        const f = toFine(p);
        if (!f) return null;
        return { f, a: len(p) - world.radius - groundAt(f.x, f.y) };
    };
    for (let t = 1; t < 30000; t *= 1.05) {
        const s = above(t);
        if (!s) return null;
        if (s.a < 0) {
            let lo = prev, hi = t;
            for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; const q = above(m); if (q && q.a < 0) hi = m; else lo = m; }
            return above(hi).f;
        }
        prev = t;
    }
    return null;
}

function placeHole(where) {
    const f = where === 'camera' ? toFine(camera.position) : viewTarget();
    if (!f) { perf.showMessage('No ground there.'); return; }
    holeCentre = f;
    rebuildHole();
}

// ── Frame ───────────────────────────────────────────────────────────────

function ensureDepth(width, height) {
    if (depthTexture && depthTexture.width === width && depthTexture.height === height) return;
    depthTexture?.destroy();
    depthTexture = device.createTexture({ label: 'lab depth', size: [width, height], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT });
}

function sunDirection() {
    // Angles in the patch's local frame (east = face +u, north = face +v).
    const c = holeCentre;
    const up = norm(surfacePoint(c.x, c.y, 0));
    const e = norm(surfacePoint(c.x + 1000, c.y, 0).map((v, i) => v - surfacePoint(c.x, c.y, 0)[i]));
    const n = [up[1] * e[2] - up[2] * e[1], up[2] * e[0] - up[0] * e[2], up[0] * e[1] - up[1] * e[0]];
    const el = S.view.sunElevation * Math.PI / 180, az = S.view.sunAzimuth * Math.PI / 180;
    return norm([0, 1, 2].map(i => n[i] * Math.cos(el) * Math.cos(az) + e[i] * Math.cos(el) * Math.sin(az) + up[i] * Math.sin(el)));
}

function renderFrame(context, format, dt) {
    frame++;
    const ratio = Math.min(window.devicePixelRatio || 1, S.view.pixelRatio);
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    ensureDepth(width, height);
    camera.fovDeg = S.view.fov;
    camera.update(dt, width / height);
    streamer.maxInFlight = S.gen.maxInFlight;

    const cameraFine = toFine(camera.position);
    if (!S.lod.freeze || !selection) {
        const lodFactor = height / (2 * Math.tan(S.view.fov * Math.PI / 360));
        const cam = camera.position;
        selection = tree.select({
            resident: (key) => pool.has(key),
            distanceTo: (x, y) => {
                const p = surfacePoint(x, y, S.lod.heightSource ? groundAt(x, y) : 0);
                return Math.hypot(p[0] - cam[0], p[1] - cam[1], p[2] - cam[2]);
            },
            lodFactor, threshold: S.lod.threshold, quantize: S.lod.quantize,
            hole, equalDepth: S.hole.equalDepth, cameraFine,
        });
    }
    for (const t of selection.drawn) pool.touch(t.key, frame);
    streamer.want(selection.requests);
    streamer.pump(frame, selection.retain);

    // Uncut tiles first (one instanced draw), then each cut tile.
    const uncut = selection.drawn.filter(t => !t.cutsHole);
    const cutTiles = selection.drawn.filter(t => t.cutsHole);
    const ordered = [...uncut, ...cutTiles];
    const encoder = device.createCommandEncoder({ label: 'lab frame' });
    const offsets = holeBuilder.update(encoder, cutTiles, tree);
    const layerOf = (key) => pool.layerOf(key);
    const count = renderer.writeTiles(ordered, layerOf, tree.face, tree.edgeStitch(ordered, layerOf));
    renderer.writeUniforms({
        camera: camera.splitPosition(), view: camera.view, projection: camera.projection,
        planetRadius: world.radius, heightScale: world.heightScale, sunDir: sunDirection(), exposure: S.view.exposure,
        hole: hole && tree.holeInside(hole) ? hole : null, fineGrid: tree.fineGrid, face: tree.face,
        mode: S.view.mode, markUnderside: S.view.markUnderside && S.view.cull, fogDensity: S.view.fog,
        overlay: (S.view.wire ? OVERLAY.wire : 0) | (S.view.tileEdges ? OVERLAY.tileEdges : 0) | (S.view.lattice ? OVERLAY.lattice : 0)
            | (S.view.rim ? OVERLAY.rim : 0) | (S.view.region ? OVERLAY.region : 0),
    });
    const pass = encoder.beginRenderPass({
        label: 'lab draw terrain',
        colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
        depthStencilAttachment: { view: depthTexture.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
    });
    renderer.draw(pass, {
        uncut: Math.min(uncut.length, count),
        cut: cutTiles.map((t, i) => ({ instance: uncut.length + i, offset: offsets.get(t.key) })).filter(c => c.instance < count),
        cull: S.view.cull ? 'none' : 'front', ghost: S.hole.ghost,
    });
    pass.end();
    device.queue.submit([encoder.finish()]);
    updateHud(cameraFine, cutTiles.length, ordered.length);
}

let hudAt = 0;
function updateHud(cameraFine, cut, drawn) {
    const now = performance.now();
    if (now - hudAt < 200) return;
    hudAt = now;
    const h = selection.hole;
    const depths = {};
    for (const t of selection.drawn) depths[t.depth] = (depths[t.depth] ?? 0) + 1;
    const holeText = !hole ? 'no hole'
        : !h.inside ? 'hole outside the patch'
            : `hole ${hole.width}×${hole.height} cells of ${S.hole.lattice} m · cut from depth ${h.carveDepth} `
            + (S.hole.equalDepth ? `· region wants ${h.desiredDepth}, ready ${h.readyDepth} · ${h.active ? `<b>cut</b> in ${cut} tiles` : 'not cut (too coarse)'} · nearest ${h.distanceM.toFixed(0)} m`
                : `· each tile alone · cut in ${cut} tiles`);
    const pos = cameraFine ? `${((cameraFine.x - tree.bounds.x0) * tree.fineMeters).toFixed(0)}, ${((cameraFine.y - tree.bounds.y0) * tree.fineMeters).toFixed(0)} m in patch` : 'off the patch';
    const above = cameraFine && streamer.heightAt(tree, cameraFine.x, cameraFine.y) != null ? 'above ground' : 'above sea level (no ground data here)';
    hud.innerHTML = `${camera.heightAboveGround.toFixed(1)} m ${above} · ${camera.speed.toFixed(1)} m/s · ${pos}<br>`
        + `${holeText}<br>`
        + `drawn ${drawn} (by depth ${Object.entries(depths).map(([d, n]) => `${d}:${n}`).join(' ')}) · pool ${pool.used}/${pool.layers}`
        + `${holeBuilder.overflow ? ` · <span class="warn">${holeBuilder.overflow} cut tiles over capacity</span>` : ''}`
        + `${S.lod.freeze ? ' · <span class="warn">LOD frozen</span>' : ''}`;
}

// ── Controls ────────────────────────────────────────────────────────────

function buildControls() {
    const bind = (o, k, after) => ({ get: () => o[k], set: (v) => { o[k] = v; after?.(); } });
    const holeChanged = () => rebuildHole();
    const sections = [
        { title: 'Hole', open: true, controls: [
            { label: 'Cut a hole', type: 'toggle', ...bind(S.hole, 'enabled', holeChanged) },
            { label: 'Shape', type: 'select', options: HOLE_SHAPES.map((s, i) => [i, s]), ...bind(S.hole, 'shape', holeChanged) },
            { label: 'Width (m)', min: 2, max: 256, step: 1, digits: 0, ...bind(S.hole, 'sizeX', holeChanged) },
            { label: 'Depth (m)', min: 2, max: 256, step: 1, digits: 0, ...bind(S.hole, 'sizeY', holeChanged) },
            { label: 'Lattice', type: 'select', options: LATTICES.map(m => [m, `${m} m (from depth ${tree.carveDepth(m / tree.fineMeters)})`]), ...bind(S.hole, 'lattice', holeChanged) },
            { label: 'Blob seed', min: 1, max: 50, step: 1, digits: 0, ...bind(S.hole, 'seed', holeChanged) },
            { label: 'Equal depth', type: 'toggle', ...bind(S.hole, 'equalDepth') },
            { label: 'Show removed cells', type: 'toggle', ...bind(S.hole, 'ghost') },
        ] },
        { title: 'View', open: true, controls: [
            { label: 'Shading', type: 'select', options: SHADE_MODES.map((m, i) => [i, m]), ...bind(S.view, 'mode') },
            { label: 'Triangles', type: 'toggle', ...bind(S.view, 'wire') },
            { label: 'Tile edges', type: 'toggle', ...bind(S.view, 'tileEdges') },
            { label: 'Lattice', type: 'toggle', ...bind(S.view, 'lattice') },
            { label: 'Rim', type: 'toggle', ...bind(S.view, 'rim') },
            { label: 'Hole region', type: 'toggle', ...bind(S.view, 'region') },
            { label: 'Draw undersides', type: 'toggle', ...bind(S.view, 'cull') },
            { label: 'Mark undersides', type: 'toggle', ...bind(S.view, 'markUnderside') },
            { label: 'Sun elevation', min: -5, max: 90, digits: 0, ...bind(S.view, 'sunElevation') },
            { label: 'Sun azimuth', min: 0, max: 360, digits: 0, ...bind(S.view, 'sunAzimuth') },
            { label: 'Exposure', min: 0.2, max: 3, ...bind(S.view, 'exposure') },
            { label: 'Fog (1/km)', min: 0, max: 0.2, digits: 3, get: () => S.view.fog * 1000, set: (v) => { S.view.fog = v / 1000; } },
            { label: 'Field of view', min: 30, max: 100, digits: 0, ...bind(S.view, 'fov') },
            { label: 'Pixel ratio', type: 'select', options: [[1, '1×'], [1.5, '1.5×'], [2, '2×']], ...bind(S.view, 'pixelRatio') },
        ] },
        { title: 'LOD & streaming', controls: [
            { label: 'Error threshold (px)', min: 64, max: 2048, step: 16, digits: 0, ...bind(S.lod, 'threshold') },
            { label: 'Distance from', type: 'select', options: [[0, 'sea level (game default)'], [1, 'ground']], ...bind(S.lod, 'heightSource') },
            { label: 'Freeze selection', type: 'toggle', ...bind(S.lod, 'freeze') },
            { label: 'Tiles in flight', min: 1, max: 16, step: 1, digits: 0, ...bind(S.gen, 'maxInFlight') },
        ] },
    ];
    S.lod.threshold = world.lodThreshold;
    panel = buildPanel(document.querySelector('#panel'), sections);
    const actions = document.querySelector('#actions');
    const button = (label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.addEventListener('click', fn); actions.append(b); };
    button('Hole under camera', () => placeHole('camera'));
    button('Hole at view centre', () => placeHole('view'));
    button('Regenerate tiles', () => streamer.reset());
    button('New site', () => newSite().catch(fail));
    const views = document.querySelector('#presets');
    for (const [name, v] of Object.entries(VIEWS)) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = `${v.key} ${v.label}`;
        b.addEventListener('click', () => goTo(name).catch(fail)); views.append(b);
    }
}

async function newSite() {
    status.textContent = 'Looking for a mountain side…';
    const site = await findSite(tree.face, 0.1 + Math.random() * 0.8, 0.1 + Math.random() * 0.8);
    await buildPatch(site);
    console.info('[carve lab] site', site);
}

// ── Benchmarks ──────────────────────────────────────────────────────────

const wait = (ms) => new Promise(r => setTimeout(r, ms));

/** Pause drawing and streaming so a benchmark has the GPU to itself. */
async function exclusive(fn) {
    renderingPaused = true;
    streamer.paused = true;
    try {
        await streamer.idle();
        await profiler.flush();
        return await fn();
    } finally {
        streamer.paused = false;
        renderingPaused = false;
    }
}

function tilesAround(depth, count) {
    const c = toFine(camera.position) ?? holeCentre;
    const s = tree.span(depth);
    const cx = Math.floor(c.x / s), cy = Math.floor(c.y / s);
    const out = [];
    for (let r = 0; out.length < count && r < 64; r++) {
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r || out.length >= count) continue;
            if (tree.contains(depth, cx + dx, cy + dy)) out.push({ depth, x: cx + dx, y: cy + dy });
        }
    }
    return out;
}

/**
 * Generate tiles one at a time with nothing else on the GPU, and report each
 * tile's GPU pass time (sum of its passes), CPU time in generateTile() and
 * the time until the GPU finished, by depth and by pass.
 * @param {object} [o]
 * @param {number[]} [o.depths]          default: every depth below the patch root
 * @param {number} [o.tilesPerDepth=6]
 * @param {'EMERGENCY'|'GEOMETRY'|'MATERIAL'|'FULL'} [o.outputs='GEOMETRY']  production output presets
 * @param {number} [o.warmup=2]          untimed tiles first (pipeline warm-up)
 */
async function benchGeneration({ depths = null, tilesPerDepth = 6, outputs = 'GEOMETRY', warmup = 2 } = {}) {
    const types = (OUTPUT_PRESETS[outputs] ?? OUTPUT_PRESETS.GEOMETRY).filter(t => t !== 'coarseColor');
    depths ??= Array.from({ length: world.maxDepth - tree.rootDepth }, (_, i) => tree.rootDepth + 1 + i);
    perf.showMessage(`Benchmarking ${outputs} generation…`);
    const result = await exclusive(async () => {
        const runs = [];
        const all = depths.flatMap(d => tilesAround(d, tilesPerDepth));
        for (const t of all.slice(0, warmup)) destroyTextures(await world.tileGenerator.generateTile(new TileAddress(tree.face, t.depth, t.x, t.y), null, types));
        await device.queue.onSubmittedWorkDone();
        for (const t of all) {
            const scope = `bench ${t.depth}/${t.x}/${t.y} #${runs.length}`;
            profiler.scope = scope;
            const t0 = performance.now();
            const textures = await world.tileGenerator.generateTile(new TileAddress(tree.face, t.depth, t.x, t.y), null, types);
            const t1 = performance.now();
            profiler.scope = null;
            await device.queue.onSubmittedWorkDone();
            const t2 = performance.now();
            destroyTextures(textures);
            runs.push({ ...t, scope, cpuMs: t1 - t0, latencyMs: t2 - t0 });
        }
        await profiler.flush();
        const perPass = new Map();
        for (const r of runs) {
            const passes = profiler.stats({ scope: r.scope });
            r.gpuMs = passes.reduce((a, p) => a + p.totalMs, 0);
            r.passes = Object.fromEntries(passes.map(p => [p.name, p.totalMs]));
            for (const p of passes) {
                const e = perPass.get(p.name) ?? { name: p.name, total: 0, count: 0 };
                e.total += p.totalMs; e.count += p.count;
                perPass.set(p.name, e);
            }
        }
        const summary = (values) => {
            const v = [...values].sort((a, b) => a - b);
            return { avg: v.reduce((a, b) => a + b, 0) / v.length, p50: v[Math.floor(v.length / 2)], p95: v[Math.min(v.length - 1, Math.floor(v.length * 0.95))], max: v[v.length - 1] };
        };
        return {
            kind: 'generation', outputs: types, preset: outputs, tiles: runs.length, quantized: profiler.quantized,
            timestampQuery: profiler.supported, adapter: backend.adapter?.info ? { ...pick(backend.adapter.info, ['vendor', 'architecture', 'device', 'description']) } : null,
            at: new Date().toISOString(), site: lab.site,
            byDepth: depths.map(d => {
                const rs = runs.filter(r => r.depth === d);
                return { depth: d, tileMeters: world.faceSizeM / 2 ** d, count: rs.length, gpuMs: summary(rs.map(r => r.gpuMs)), cpuMs: summary(rs.map(r => r.cpuMs)), latencyMs: summary(rs.map(r => r.latencyMs)) };
            }).filter(r => r.count),
            passesPerTile: [...perPass.values()].map(p => ({ name: p.name, count: p.count, avgMsPerTile: p.total / runs.length })).sort((a, b) => b.avgMsPerTile - a.avgMsPerTile),
            runs: runs.map(({ scope: _scope, ...r }) => r),
        };
    });
    lab.lastResult = lab.lastBench = result;
    perf.showGenerationBench(result);
    console.table(result.byDepth.map(r => ({ depth: r.depth, tileM: r.tileMeters, n: r.count, gpuAvg: r.gpuMs.avg, gpuP95: r.gpuMs.p95, cpu: r.cpuMs.avg, latency: r.latencyMs.avg })));
    return result;
}

/** Rebuild the current cut tiles' index lists `builds` times and time the compute pass. */
async function benchHoleIndex({ builds = 50 } = {}) {
    const cutTiles = selection?.drawn.filter(t => t.cutsHole) ?? [];
    if (!cutTiles.length) { perf.showMessage('No tile is cut right now: fly closer to the hole.'); return null; }
    const result = await exclusive(async () => {
        const scope = `bench hole index #${performance.now()}`;
        profiler.scope = scope;
        for (let i = 0; i < builds; i++) {
            holeBuilder.invalidate();
            const encoder = device.createCommandEncoder({ label: 'lab hole index bench' });
            holeBuilder.update(encoder, cutTiles, tree);
            device.queue.submit([encoder.finish()]);
        }
        profiler.scope = null;
        await profiler.flush();
        const s = profiler.stats({ scope }).find(p => p.name === 'lab hole index');
        return { kind: 'holeIndex', builds, tiles: cutTiles.length, gpuMs: s ? { avg: s.avgMs, p50: s.p50Ms, p95: s.p95Ms, max: s.maxMs } : null, quantized: profiler.quantized, at: new Date().toISOString() };
    });
    holeBuilder.invalidate();
    lab.lastResult = lab.lastHoleBench = result;
    if (result.gpuMs) perf.showHoleBench(result);
    return result;
}

function pick(o, keys) { return Object.fromEntries(keys.map(k => [k, o[k]])); }

// ── Keys, API, lifecycle ────────────────────────────────────────────────

window.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLElement && event.target.closest('input, select, textarea')) return;
    const view = Object.entries(VIEWS).find(([, v]) => v.key === event.key);
    if (view && tree) goTo(view[0]).catch(fail);
    if (event.code === 'KeyH') document.body.classList.toggle('hide-ui');
});
window.addEventListener('pagehide', () => {
    lab.stopped = true;
    camera?.dispose();
    profiler?.uninstall();
}, { once: true });

// defineProperties, not assign: assign would copy the getters' current (empty) values.
Object.defineProperties(lab, Object.getOwnPropertyDescriptors({
    settings: S,
    get world() { return world; }, get tree() { return tree; }, get pool() { return pool; }, get streamer() { return streamer; },
    get profiler() { return profiler; }, get camera() { return camera; }, get selection() { return selection; }, get hole() { return hole; },
    /** Change hole settings (any of S.hole) and rebuild it. */
    setHole(options = {}) { Object.assign(S.hole, options); if (options.centre) holeCentre = options.centre; rebuildHole(); panel?.refresh(); },
    placeHole, goTo, benchGeneration, benchHoleIndex,
    /** Wait until nothing is queued or generating (e.g. after moving the camera). */
    async settle({ timeoutMs = 30000, quietFrames = 10 } = {}) {
        const end = performance.now() + timeoutMs;
        let quiet = 0;
        while (performance.now() < end && quiet < quietFrames) {
            await wait(50);
            quiet = streamer.queue.length === 0 && streamer.inFlight.size === 0 ? quiet + 1 : 0;
        }
        return quiet >= quietFrames;
    },
    regenerate() { streamer.reset(); },
}));

start().catch(fail);
