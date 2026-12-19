import { WebGPUBackend } from '../core/renderer/backend/webgpuBackend.js';
import { TileAddress } from '../core/world/quadtree/tileAddress.js';
import { OUTPUT_PRESETS } from '../core/world/quadtree/terrainOutputs.js';
import { buildPanel } from '../cloud_lab/labPanel.js';
import { createWorld, TilePool, TileStreamer, readHeights, destroyTextures } from './tileSource.js';
import { PatchTree } from '../core/world/carve/patchTree.js';
import { TileShaper } from '../core/world/carve/tileShaper.js';
import { createLandform, LANDFORM_PARAMS } from '../core/world/carve/landform.js';
import { FEATURES, featureById, defaultParams, allParams, readParams } from '../core/world/carve/features/index.js';
import { CarvedFeature, GROUND_PAD } from '../core/world/carve/carvedFeature.js';
import { InsertMesher } from '../core/world/carve/insert/insertMesher.js';
import { SegmentPool } from '../core/world/carve/insert/segmentPool.js';
import { checkSegments } from '../core/world/carve/insert/insertCheck.js';
import { rimEdges } from '../core/world/carve/insert/segmentCut.js';
import { Rocks, ROCK_PARAMS } from './additive/rocks.js';
import { ROCK_DRAW_WGSL } from './additive/rockDraw.js';
import { segmentsInView } from '../core/world/carve/segmentCull.js';
import { MeshBudget } from '../core/world/carve/meshBudget.js';
import { VERTEX_BYTES } from '../core/world/carve/insert/insertMesh.wgsl.js';
import { cubePoint } from '../core/world/carve/patchFrame.js';
import { HoleIndexBuilder } from '../core/world/carve/holeIndex.js';
import { LabTerrainRenderer } from './terrainDraw.js';
import { SHADE_MODES, CRACK_MODE, OVERLAY } from './labTerrain.wgsl.js';
import { FlyCamera } from './flyCamera.js';
import { GpuProfiler } from './gpuProfiler.js';
import { ProfilePanel } from './profilePanel.js';

const params = new URLSearchParams(location.search);
const num = (key, fallback) => (params.has(key) && Number.isFinite(Number(params.get(key))) ? Number(params.get(key)) : fallback);

const canvas = document.querySelector('canvas');
const status = document.querySelector('#status');
const hud = document.querySelector('#hud');

// ── Cube-face maths (the planet is centred at the origin) ───────────────

/** Face UV of a direction, projected onto `face` (valid on that face's side of the planet). */
function faceUV(face, p) {
    const [x, y, z] = p;
    const st = [[-z / x, y / x], [z / -x, y / -x], [x / y, -z / y], [x / -y, z / -y], [x / z, y / z], [-x / -z, y / -z]][face];
    return [(st[0] + 1) / 2, (st[1] + 1) / 2];
}
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// ── Settings (every control writes these) ───────────────────────────────

const SITES = ['plains', 'mountain side'];
const S = {
    site: { terrain: params.get('terrain') === 'mountain' ? 1 : 0 },
    landform: readParams(LANDFORM_PARAMS, key => params.get(key === 'landShape' ? 'landform' : key) ?? undefined),
    rocks: readParams(ROCK_PARAMS, key => params.get(key) ?? undefined),
    feature: { generator: featureById(params.get('feature')).id, params: {} },
    hole: { enabled: params.get('hole') !== '0', lattice: num('lattice', 8), insert: true, cull: true, ghost: false },
    lod: { threshold: 512, heightSource: 1, freeze: false, quantize: 4, rockScale: num('rockScale', 1.5), depths: num('depths', 0), randomSeed: num('depthSeed', 1), batch: num('batch', 12) },
    gen: { maxInFlight: num('inflight', 4), meshMs: num('meshMs', 3), piecesPerFrame: num('pieces', 16) },
    view: { mode: 0, wire: false, tileEdges: false, lattice: false, rim: false, region: false, cull: 0, markUnderside: true, sunElevation: 48, sunAzimuth: 150, exposure: 0.7, fog: 0.00003, pixelRatio: num('dpr', 1), fov: 75 },
};
if (S.feature.generator === 'cliffs' && !params.has('landform')) S.landform.landShape = 1;
// Rocks are looked at on untouched land, unless a feature is asked for too.
if (S.rocks.rocks && !params.has('feature') && !params.has('hole')) S.hole.enabled = false;
if (S.rocks.rocks === 2 && !params.has('terrain')) S.site.terrain = 1;
// Every generator keeps its own control values; URL parameters set their start.
for (const g of FEATURES) S.feature.params[g.id] = defaultParams(g, key => params.get(key) ?? undefined);
const LATTICES = [1, 2, 4, 8, 16, 32];
/** Pieces in one build, and how many unused ones are kept for coming back. */
const PIECES_PER_BUILD = 48, PIECES_KEPT = 600;

// ── Start-up ────────────────────────────────────────────────────────────

const backend = new WebGPUBackend(canvas, { optionalFeatures: ['timestamp-query'] });
let device, world, profiler, shaper, landform = null, shapesLeft = 0, pool, streamer, tree, holeBuilder, renderer, camera, panel, perf;
// The feature being drawn and, after a change, the one being built to replace it.
let feature = null, nextFeature = null, featureDirty = false, mesher = null, segmentPool = null, rocks = null, shown = null, inView = null;
const meshBudget = new MeshBudget();
let holeCentre = null, selection = null, frame = 0, renderingPaused = false, depthTexture = null;
const lab = { ready: false };
window.carveLab = lab;

function fail(error) {
    status.textContent = `Failed: ${error?.message ?? error}`;
    status.classList.add('error');
    console.error(error);
    lab.error = String(error?.message ?? error);
}

/**
 * Pick a site on land. Mountain side: in two large tiles the texel with the
 * most relief around it, then, in the patch's own tile, the spot near its
 * centre whose slope is closest to `slopeDeg`. Plains: the least relief, then
 * the flattest wide spot, kept off ground that is perfectly level.
 */
async function findSite(face, u, v, { rootDepth = num('patchDepth', 7), plains = S.site.terrain === 0, slopeDeg = num('slope', plains ? 1.5 : S.rocks.rocks ? 20 : 32) } = {}) {
    const size = world.tileSize;
    const sample = async (depth) => {
        const address = TileAddress.fromFaceUV(face, Math.min(u, 1 - 1e-9), Math.min(v, 1 - 1e-9), depth);
        const textures = await world.tileGenerator.generateTile(address, null, ['height']);
        const heights = await readHeights(device, textures.height._gpuTexture.texture, size);
        destroyTextures(textures);
        return { address, at: (i, j) => heights[j * size + i] * world.heightScale };
    };
    const choose = ({ address }, i, j) => {
        const g = 2 ** address.depth;
        u = (address.x + i / (size - 1)) / g;
        v = (address.y + j / (size - 1)) / g;
    };
    const land = plains ? 25 : 10;
    for (const depth of [2, 5]) {
        const t = await sample(depth);
        // Plains need level land over the whole next tile, not just around one texel.
        const reach = plains ? (depth === 2 ? 5 : 12) : 2, step = plains ? 2 : 1;
        let best = -Infinity, bi = size >> 1, bj = size >> 1;
        for (let j = reach + 1; j < size - reach - 1; j += step) {
            for (let i = reach + 1; i < size - reach - 1; i += step) {
                let lo = Infinity, hi = -Infinity;
                for (let dj = -reach; dj <= reach; dj += step) for (let di = -reach; di <= reach; di += step) {
                    const x = t.at(i + di, j + dj);
                    lo = Math.min(lo, x); hi = Math.max(hi, x);
                }
                const score = plains
                    ? (lo > land ? 0 : -1e5 + Math.min(t.at(i, j), land)) - (hi - lo)
                    : (hi - lo) * (t.at(i, j) > land ? 1 : 0.05);
                if (score > best) { best = score; bi = i; bj = j; }
            }
        }
        choose(t, bi, bj);
    }
    const t = await sample(rootDepth);
    const texelM = world.faceSizeM / 2 ** rootDepth / (size - 1);
    const target = Math.tan(slopeDeg * Math.PI / 180);
    const span = plains ? 4 : 1;        // texels either side the slope is measured over
    let best = -Infinity, bi = size >> 1, bj = size >> 1;
    for (let j = size * 0.3 | 0; j < size * 0.7; j++) {
        for (let i = size * 0.3 | 0; i < size * 0.7; i++) {
            const tan = Math.hypot(t.at(i + span, j) - t.at(i - span, j), t.at(i, j + span) - t.at(i, j - span)) / (2 * span * texelM);
            const centre = Math.hypot(i - size / 2, j - size / 2) / size;
            const bumps = plains ? Math.abs(t.at(i, j) - (t.at(i + span, j) + t.at(i - span, j) + t.at(i, j + span) + t.at(i, j - span)) / 4) / (span * texelM) : 0;
            // Rocks are looked at below the snow.
            const snow = S.rocks.rocks ? Math.max(0, t.at(i, j) - 2200) / 250 : 0;
            const score = (t.at(i, j) > land ? 0 : -10) - snow - Math.abs(tan - target) - 2 * bumps - centre * (plains ? 0.05 : 0.5);
            if (score > best) { best = score; bi = i; bj = j; }
        }
    }
    choose(t, bi, bj);
    return { face, u, v, heightM: t.at(bi, bj), terrain: SITES[plains ? 0 : 1] };
}

async function start() {
    status.textContent = 'Starting WebGPU…';
    await backend.initialize();
    device = backend.device;
    device.addEventListener('uncapturederror', (event) => fail(event.error));
    profiler = new GpuProfiler(device);
    profiler.onSample = (name, ms) => { if (name === 'lab insert mesh' && !renderingPaused) meshBudget.timed(ms); };
    status.textContent = 'Building the terrain generator…';
    world = await createWorld(device);

    const face = num('face', 4);
    status.textContent = `Looking for a site (${SITES[S.site.terrain]})…`;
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
    perf.buttons.benchInsert.addEventListener('click', () => benchInsert().catch(fail));
    perf.buttons.copy.addEventListener('click', () => navigator.clipboard?.writeText(JSON.stringify(lab.lastResult ?? null, null, 2)));
    buildControls();
    status.textContent = 'Drag to look · WASD fly · E/Space up · Q/C down · Shift fast · Alt slow · wheel speed · 1–8 views · H hide UI';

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
        shaper = new TileShaper(device, { pool, size: world.tileSize });
        holeBuilder = new HoleIndexBuilder(device, { segments: world.tileSize });
        segmentPool = new SegmentPool(device);
        mesher = new InsertMesher(device, { pool, segmentPool, segments: world.tileSize });
        renderer = new LabTerrainRenderer(device, backend.format, { pool, segmentPool, holeBuilder, segments: world.tileSize, extraWGSL: ROCK_DRAW_WGSL });
        rocks = new Rocks(device, backend.format, { module: renderer.module, terrainLayout: renderer.layout });
        camera = new FlyCamera(canvas, { fovDeg: S.view.fov });
        camera.radius = world.radius;
        camera.groundHeightAt = (p) => {
            const f = toFine(p);
            return f ? streamer.heightAt(tree, f.x, f.y) : null;
        };
    }
    dropFeatures();
    rocks.clear();
    setLandform();
    if (streamer) streamer.reset();
    else streamer = new TileStreamer({ device, world, pool, shaper, face: site.face, maxInFlight: S.gen.maxInFlight });
    streamer.face = site.face;
    streamer.keepHeightsToDepth = groundDepth();
    streamer.heights.clear();
    streamer.heightOrder = [];
    holeCentre = { x: site.u * tree.fineGrid, y: site.v * tree.fineGrid };
    changeFeature();
    goTo('overview').catch(fail);
}

const patchMeters = () => (tree.bounds.x1 - tree.bounds.x0) * tree.fineMeters;
function setLandform() { landform = createLandform(S.landform, patchMeters()); shaper.setLandform(landform, tree); }

/** The landform is part of the tiles: all of them again, once the sliders rest. */
function changeLandform() {
    clearTimeout(changeLandform.timer);
    landformPending = true;
    changeLandform.timer = setTimeout(() => { landformPending = false; setLandform(); regenerate(); panel?.refresh(); }, 250);
}
let landformPending = false;

/** Some generators have nothing to stand on without one. */
function needLandform() { if (generator().wholePatch && S.landform.landShape === 0) { S.landform.landShape = 1; changeLandform(); } }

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

// ── The feature ─────────────────────────────────────────────────────────

/** Features are measured from tiles of this depth, whatever depth they are drawn at. */
const groundDepth = () => Math.min(tree.rootDepth + 2, tree.maxDepth);
const generator = () => featureById(S.feature.generator);
const featureParams = () => S.feature.params[S.feature.generator];

/** Resolved values and notes for the current controls. */
function resolveControls() { return generator().resolve(featureParams(), { latticeMeters: S.hole.lattice, site: { landform, sizeM: patchMeters() } }); }

function makeFeature() {
    if (!S.hole.enabled) return null;
    const f = new CarvedFeature({ generator: generator(), params: featureParams(), centre: holeCentre, latticeMeters: S.hole.lattice, tree, world, landform });
    if (!f.hole.cellCount) return null;
    if (f.hole.width * f.hole.height > holeBuilder.maxMaskCells) {
        perf?.showMessage(`The hole needs ${f.hole.width * f.hole.height} lattice cells; the lab holds ${holeBuilder.maxMaskCells}.`);
        return null;
    }
    if (!tree.holeInside(f.hole)) perf?.showMessage('The feature does not fit inside the patch; move it or make it smaller.');
    if (f.hasMesh) mesher.prepare(f.generator);
    return f;
}

/** Something about the feature changed. The old one stays up until the new one can be drawn. */
function changeFeature() { featureDirty = true; showNotes(); }

function dropFeature(f) {
    if (!f) return;
    mesher?.cancel(f);
    f.clear(segmentPool);
}
function dropFeatures() { dropFeature(feature); dropFeature(nextFeature); feature = nextFeature = null; selection = null; holeBuilder?.setHole(null); }

function adoptFeature(f) {
    dropFeature(feature);
    feature = f;
    nextFeature = null;
    holeBuilder.setHole(f?.hole ?? null);
}

function stepFeatureChange() {
    // While sliders move, let a replacement finish (unless it is stuck streaming) before starting the next.
    if (!featureDirty || (nextFeature && performance.now() - nextFeature.createdAt < 400)) return;
    featureDirty = false;
    dropFeature(nextFeature);
    nextFeature = null;
    const f = makeFeature();
    if (f && feature) nextFeature = f; else adoptFeature(f);
}

/** Should this cube or tile be split? By distance, or forced for testing. */
function depthRule(f, height) {
    const { depths, randomSeed } = S.lod;
    if (depths === 1) {
        // Finest around a few random points, falling off as steeply as the rules allow.
        let h = randomSeed * 7919;
        const random = () => { h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) + 0x6d2b79f5 | 0; return ((h ^ (h >>> 13)) >>> 0) / 2 ** 32; };
        const all = f.cut.whole, at = (a, b) => a + random() * (b - a);
        const points = Array.from({ length: 1 + Math.floor(random() * 3) }, () => [at(all.x0, all.x1), at(all.y0, all.y1), at(all.z0, all.z1)]);
        return n => points.some(p => boxGap(n.box, ...p) < 0.02 * tree.span(n.depth) * tree.fineMeters);
    }
    if (depths > 1) return n => n.depth < depths;
    const lod = { lodFactor: height / (2 * Math.tan(S.view.fov * Math.PI / 360)), threshold: S.lod.threshold, quantize: S.lod.quantize };
    // Split nodes are kept a little longer, so that nothing flips back and forth at the limit.
    return (n, split) => tree.wantsSplit(n.depth, boxDistance(n.box) * (split ? 0.88 : 1) * S.lod.rockScale, lod);
}

const outside = (v, a, b) => Math.max(a - v, 0, v - b);
const boxGap = (b, x, y, z) => Math.hypot(outside(x, b.x0, b.x1), outside(y, b.y0, b.y1), outside(z, b.z0, b.z1));

/** Metres from the camera to a box around the current feature (flat, which is close enough at this size). */
let boxDistance = () => Infinity;
function boxDistanceFor(f, cameraFine) {
    if (!cameraFine) return () => Infinity;
    const x = (cameraFine.x - f.centre.x) * tree.fineMeters, y = (cameraFine.y - f.centre.y) * tree.fineMeters, z = len(camera.position) - world.radius;
    return b => boxGap(b, x, y, z);
}

/** The tiles a feature's ground is measured from, and those above them. */
function groundTiles(f) {
    const tiles = new Map(), b = f.hole.bounds, pad = GROUND_PAD / tree.fineMeters, inPatch = (v, lo, hi) => Math.min(Math.max(v, lo), hi - 1);
    for (let d = tree.rootDepth + 1; d <= groundDepth(); d++) {
        const at = (v, lo, hi) => Math.floor(inPatch(v, lo, hi) / tree.span(d)), p = tree.bounds;
        for (let y = at(b.y0 - pad, p.y0, p.y1); y <= at(b.y1 + pad, p.y0, p.y1); y++) {
            for (let x = at(b.x0 - pad, p.x0, p.x1); x <= at(b.x1 + pad, p.x0, p.x1); x++) { const t = tree.tile(d, x, y); tiles.set(t.key, t); }
        }
    }
    return tiles;
}

/** Advance one feature's cut; returns the tiles it needs, or null when there is nothing to do. */
function stepFeature(f, cameraFine, height) {
    if (!f || f.error || !tree.holeInside(f.hole)) return null;
    if (!f.prepare((x, y) => streamer.heightAt(tree, x, y, groundDepth()), landform ? (x, y) => streamer.heightAt(tree, x, y, groundDepth(), streamer.oldHeights) : undefined)) return { tiles: groundTiles(f), missing: [], changed: false };
    boxDistance = boxDistanceFor(f, cameraFine);
    f.distanceM = boxDistance(f.cut.whole);
    const carve = f.cut.carveDepth, lod = { lodFactor: height / (2 * Math.tan(S.view.fov * Math.PI / 360)), threshold: S.lod.threshold, quantize: S.lod.quantize };
    // The hole is cut while its nearest point wants the carve depth or finer.
    const active = carve === tree.rootDepth || tree.wantsSplit(carve - 1, f.distanceM * (f.cut.drawn ? 0.92 : 1), lod) || S.lod.depths > 0;
    const step = f.cut.update({ wants: depthRule(f, height), distance: boxDistance, active, resident: key => pool.has(key), pieces: f.pieces, budget: S.lod.batch });
    if (step.changed) {
        for (const p of f.cut.drawn ? f.cut.drawnPieces : []) f.pieces.get(p.key).used = frame;
        f.drawnSegments = f.cut.drawn ? f.cut.drawnPieces.map(p => f.pieces.get(p.key).segment).filter(Boolean) : null;
        forgetPieces(f);
    }
    if (step.missing.length && !mesher.busy) {
        const ready = step.missing.filter(p => p.grids.every(g => g.tiles.every(t => pool.has(t.key)))).slice(0, PIECES_PER_BUILD);
        if (ready.length) {
            mesher.build(f, ready).then((built) => {
                for (const [key, segment] of built ?? []) {
                    if (f === feature || f === nextFeature) f.pieces.set(key, { segment, used: frame }); else if (segment) segmentPool.remove(segment);
                }
            }).catch((error) => { f.error = error; perf?.showMessage(`Meshing failed: ${error.message}`); console.error(error); });
        }
    }
    return step;
}

/** Drop the pieces not used for longest. */
function forgetPieces(f) {
    const inUse = new Set([...(f.cut.drawn ? f.cut.drawnPieces : []), ...(f.cut.batch?.pieces ?? [])].map(p => p.key));
    const idle = [...f.pieces].filter(([key]) => !inUse.has(key)).sort((a, b) => a[1].used - b[1].used);
    for (const [key, p] of idle.slice(0, Math.max(0, idle.length - PIECES_KEPT))) {
        if (p.segment) segmentPool.remove(p.segment);
        f.pieces.delete(key);
    }
}

// ── Rocks ───────────────────────────────────────────────────────────────

/**
 * The patch as additive/rocks.js sees it: metres east and north from a corner. North is the face's y, or the other way
 * round on faces where that would make a mirrored frame.
 */
function rockSite() {
    const m = tree.fineMeters, b = tree.bounds, sizeM = patchMeters();
    const minus = (p, q) => p.map((v, i) => v - q[i]), cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    const frame = (fx, fy, h) => {
        const at = surfacePoint(fx, fy, h), up = norm(at), e = minus(surfacePoint(fx + 1 / m, fy, h), at), along = e[0] * up[0] + e[1] * up[1] + e[2] * up[2], east = norm(e.map((v, i) => v - along * up[i]));
        return { at, up, east, north: cross(up, east), face: minus(surfacePoint(fx, fy + 1 / m, h), at) };
    };
    const middle = frame((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2, 0), flip = middle.north.reduce((s, v, i) => s + v * middle.face[i], 0) < 0;
    const fine = (x, y) => [b.x0 + x / m, flip ? b.y1 - y / m : b.y0 + y / m], patch = (f) => ({ x: (f.x - b.x0) * m, y: (flip ? b.y1 - f.y : f.y - b.y0) * m });
    const depthAt = (x, y) => {
        const [fx, fy] = fine(x, y);
        for (let d = tree.maxDepth; d > tree.rootDepth; d--) if (streamer.heights.has(tree.key(d, Math.floor(fx / tree.span(d)), Math.floor(fy / tree.span(d))))) return d;
        return tree.rootDepth;
    };
    return {
        sizeM, coarsest: groundDepth(), centre: patch(holeCentre), depthAt,
        toPatch: (p) => { const f = toFine(p); return f && patch(f); },
        land: (x, y, depth = null) => streamer.heightAt(tree, ...fine(x, y), depth),
        frameAt: (x, y, h) => frame(...fine(x, y), h),
        fine: (x, y) => { const [fx, fy] = fine(x, y); return { x: fx, y: fy }; },
    };
}

/** Where to stand to see a rock, for the rock views. */
function rockView(kinds) {
    const site = rockSite(), rock = rocks.find(kinds, site.centre);
    if (!rock) return null;
    const d = 0.62 * rock.scale * rock.piece.size + 7, land = (x, y) => site.land(x, y) ?? rock.h;
    // Outcrops from below, so that they stand against the sky, slabs from above; in the gallery from the south.
    const step = 10, gx = land(rock.x + step, rock.y) - land(rock.x - step, rock.y), gy = land(rock.x, rock.y + step) - land(rock.x, rock.y - step);
    const low = rock.piece.kind === 'slab';
    const a = S.rocks.rocks === 1 || Math.hypot(gx, gy) < 0.5 ? -Math.PI / 2 : Math.atan2(-gy, -gx) + (low ? Math.PI - 0.7 : 0.6), x = rock.x + Math.cos(a) * d, y = rock.y + Math.sin(a) * d;
    const p = site.fine(x, y), q = site.fine(rock.x, rock.y), high = rock.piece.height * rock.scale;
    return { eye: surfacePoint(p.x, p.y, land(x, y) + (low ? 5 : 1.8)), target: surfacePoint(q.x, q.y, rock.h + (low ? 0.6 : 0.42) * high) };
}

// ── Views ───────────────────────────────────────────────────────────────

const VIEWS = {
    overview: { key: '1', label: 'Overview', back: 0.75, up: 85, relative: true },
    rim: { key: '2', label: 'Rim', back: 0.62, up: 14, relative: true },
    grazing: { key: '3', label: 'Grazing', back: 1.6, up: 4, relative: true },
    above: { key: '4', label: 'Straight down', back: 0.02, up: 160 },
    below: { key: '5', label: 'From below', back: 0.05, up: -60 },
    floor: { key: '6', label: 'Gorge floor', feature: true },
    bridge: { key: '7', label: 'Land bridge', feature: true },
    far: { key: '8', label: 'Far', back: 700, up: 250 },
    outcrop: { key: '9', label: 'Outcrop', rocks: ['crag', 'ledges', 'tor'] },
    slab: { key: '0', label: 'Slab', rocks: ['slab'] },
};

for (const [name, view] of Object.entries(VIEWS)) view.name = name;

function placeCamera(view) {
    const c = holeCentre;
    const h = groundAt(c.x, c.y, lab.site?.heightM ?? 0);
    const rock = view.rocks && rockView(view.rocks);
    if (rock) { camera.lookAt(rock.eye, rock.target); return camera.pose(); }
    if (view.rocks) view = VIEWS.rim;
    const target = nextFeature ?? feature;
    const own = target?.ground ? target.generator.views?.(target.values)?.[view.name] : null;
    if (own) {
        const place = ([x, y, up]) => surfacePoint(target.centre.x + x / tree.fineMeters, target.centre.y + y / tree.fineMeters, target.groundAt(x, y) + up);
        camera.lookAt(place(own.eye), place(own.target));
        return camera.pose();
    }
    if (view.feature) view = VIEWS.rim;
    const b = target?.generator.wholePatch ? null : target?.hole.bounds;
    const sizeFine = b ? Math.max(b.x1 - b.x0, b.y1 - b.y0) : 100 / tree.fineMeters;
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
    changeFeature();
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

function selectTiles(f, height) {
    const cam = camera.position;
    return tree.select({
        resident: (key) => pool.has(key),
        distanceTo: (x, y) => {
            const p = surfacePoint(x, y, S.lod.heightSource ? groundAt(x, y) : 0);
            return Math.hypot(p[0] - cam[0], p[1] - cam[1], p[2] - cam[2]);
        },
        lodFactor: height / (2 * Math.tan(S.view.fov * Math.PI / 360)), threshold: S.lod.threshold, quantize: S.lod.quantize,
        hole: f?.hole ?? null,
        splitsAtHole: f?.cut?.drawn ? t => t.depth < f.cut.carveDepth || f.cut.drawn.tiles.has(t.key) : null,
        uncutDepth: f?.hasMesh && !f.error ? tree.carveDepth(f.hole.latticeFine) : Infinity,
    });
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
    stepFeatureChange();
    if (!S.lod.freeze || !selection) {
        // The replacement goes first: it is what the controls show.
        const next = stepFeature(nextFeature, cameraFine, height);
        // Nothing to wait for: it is complete, or it can't be cut here.
        if (nextFeature && (nextFeature.error || !tree.holeInside(nextFeature.hole) || nextFeature.cut?.settled)) adoptFeature(nextFeature);
        const own = stepFeature(feature, cameraFine, height);
        selection = selectTiles(feature, height);
        const known = new Set(selection.requests.map(q => q.key)), wanted = [];
        for (const step of [own, next]) {
            for (const [key, t] of step?.tiles ?? []) {
                selection.retain.add(key);
                if (!pool.has(key) && !known.has(key)) { known.add(key); wanted.push({ ...t, priority: t.depth * 1e9 }); }
            }
        }
        // Scattered rocks are placed by the heights of one depth, all over the patch.
        if (S.rocks.rocks === 2) {
            const d = groundDepth(), n = 2 ** (d - tree.rootDepth);
            for (let i = 0; i < n * n; i++) {
                const t = tree.tile(d, tree.rootX * n + i % n, tree.rootY * n + Math.floor(i / n));
                if (!streamer.heights.has(t.key) && !known.has(t.key)) { known.add(t.key); selection.retain.add(t.key); selection.requests.push({ ...t, priority: Infinity }); }
            }
        }
        // Tiles for changes near the feature go before the rest of the patch.
        selection.requests = [...wanted.sort((a, b) => a.priority - b.priority), ...selection.requests];
        // What is drawn of a feature keeps its tiles.
        if (feature?.cut?.drawn) for (const key of feature.cut.terrainTiles(feature.cut.drawn).keys()) selection.retain.add(key);
    }
    rocks.update({ settings: S.rocks, site: rockSite(), camera, height });
    const hole = feature?.hole ?? null;
    for (const t of selection.drawn) pool.touch(t.key, frame);
    streamer.want(selection.requests);
    streamer.pump(frame, selection.retain);

    // Uncut tiles first (one instanced draw), then each cut tile.
    const uncut = selection.drawn.filter(t => !t.cutsHole);
    const cutTiles = selection.drawn.filter(t => t.cutsHole && !t.gone);
    // Tiles with nothing left are not drawn, but their neighbours and the insert still refer to them.
    const ordered = [...uncut, ...cutTiles, ...selection.drawn.filter(t => t.gone)];
    const encoder = device.createCommandEncoder({ label: 'lab frame' });
    const offsets = holeBuilder.update(encoder, cutTiles, tree);
    shapesLeft = shaper.update(encoder, feature?.error ? null : feature, tree, mesher, world.heightScale);
    const before = mesher.recorded;
    mesher.pump(encoder, profiler.supported ? meshBudget.pieces(S.gen.meshMs, S.gen.piecesPerFrame) : S.gen.piecesPerFrame);
    if (mesher.recorded > before) meshBudget.recorded(mesher.recorded - before);
    const layerOf = (key) => pool.layerOf(key);
    const count = renderer.writeTiles(ordered, layerOf, tree.face, tree.edgeStitch(ordered, layerOf));
    renderer.writeUniforms({
        camera: camera.splitPosition(), view: camera.view, projection: camera.projection,
        planetRadius: world.radius, heightScale: world.heightScale, sunDir: sunDirection(), exposure: S.view.exposure,
        hole: hole && tree.holeInside(hole) ? hole : null, fineGrid: tree.fineGrid, face: tree.face,
        mode: S.view.mode, markUnderside: S.view.markUnderside && S.view.cull, theme: (feature?.values.theme ?? 0) | (feature?.generator.land ? 2 : 0), fogDensity: S.view.fog,
        overlay: (S.view.wire ? OVERLAY.wire : 0) | (S.view.tileEdges ? OVERLAY.tileEdges : 0) | (S.view.lattice ? OVERLAY.lattice : 0)
            | (S.view.rim ? OVERLAY.rim : 0) | (S.view.region ? OVERLAY.region : 0),
    });
    shown = S.hole.insert && feature?.segments.length ? feature.segments : null;
    inView = shown && S.hole.cull ? segmentsInView(shown, feature, camera) : shown;
    if (shown) renderer.writeInsert(feature, camera.position, ordered);
    const target = capture?.texture ?? context.getCurrentTexture();
    const pass = encoder.beginRenderPass({
        label: 'lab draw terrain',
        colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
        depthStencilAttachment: { view: depthTexture.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
    });
    renderer.draw(pass, {
        uncut: Math.min(uncut.length, count),
        cut: cutTiles.map((t, i) => ({ instance: uncut.length + i, offset: offsets.get(t.key) })).filter(c => c.instance < count),
        cull: S.view.cull ? 'none' : 'front', ghost: S.hole.ghost, insert: inView, wire: S.view.wire,
    });
    rocks.draw(pass, renderer.bindGroup, S.rocks);
    pass.end();
    capture?.encode(encoder);
    device.queue.submit([encoder.finish()]);
    mesher.afterSubmit();
    if (capture) { const c = capture; capture = null; c.done(); }
    updateHud(cameraFine, cutTiles.length, ordered.length);
}

/** Set to have the next frame drawn into a texture instead of the canvas. */
let capture = null;

let hudAt = 0;
function updateHud(cameraFine, cut, drawn) {
    const now = performance.now();
    if (now - hudAt < 200) return;
    hudAt = now;
    const hole = feature?.hole, cutNow = feature?.cut;
    const depths = {};
    for (const t of selection.drawn) depths[t.depth] = (depths[t.depth] ?? 0) + 1;
    const holeText = !hole ? 'no hole'
        : !tree.holeInside(hole) ? 'hole outside the patch'
            : `hole ${hole.width}×${hole.height} cells of ${hole.latticeFine * tree.fineMeters} m · cut from depth ${tree.carveDepth(hole.latticeFine)} · `
            + `${cutNow?.drawn ? `<b>cut</b> in ${cut} tiles` : 'not cut (too far, or loading)'} · nearest ${feature.distanceM?.toFixed(0) ?? '–'} m`
            + `${cutNow?.batch ? ` · <span class="warn">preparing ${cutNow.batch.pieces.filter(p => !feature.pieces.has(p.key)).length} pieces</span>` : ''}`;
    const byDepth = {};
    for (const g of shown ?? []) if (!g.shell) byDepth[g.depth] = (byDepth[g.depth] ?? 0) + 1;
    const pos = cameraFine ? `${((cameraFine.x - tree.bounds.x0) * tree.fineMeters).toFixed(0)}, ${((cameraFine.y - tree.bounds.y0) * tree.fineMeters).toFixed(0)} m in patch` : 'off the patch';
    const above = cameraFine && streamer.heightAt(tree, cameraFine.x, cameraFine.y) != null ? 'above ground' : 'above sea level (no ground data here)';
    const insert = shown ? `insert: ${(shown.reduce((a, g) => a + g.indexCount, 0) / 3).toLocaleString()} triangles in ${shown.length} pieces, ${(inView.reduce((a, g) => a + g.indexCount, 0) / 3).toLocaleString()} in view · cubes by depth ${Object.entries(byDepth).map(([d, n]) => `${d}:${n}`).join(' ')} · `
        + `${(shown.reduce((a, g) => a + g.bytes, 0) / 2 ** 20).toFixed(1)} MiB drawn, ${(segmentPool.usedBytes / 2 ** 20).toFixed(1)} kept of a ${(segmentPool.bytes / 2 ** 20).toFixed(0)} MiB pool · scratch ${(mesher.scratchBytes / 2 ** 20).toFixed(0)} MiB<br>` : '';
    hud.innerHTML = `${camera.heightAboveGround.toFixed(1)} m ${above} · ${camera.speed.toFixed(1)} m/s · ${pos}<br>`
        + `${holeText}<br>${insert}`
        + (rocks.list ? `rocks: ${rocks.list.count} of ${rocks.list.rocks} in view, ${Math.round(rocks.list.triangles).toLocaleString()} triangles · library ${rocks.library.built}/${rocks.library.total} meshes, ${(rocks.library.bytes / 2 ** 20).toFixed(1)} MiB${rocks.library.error ? ` · <span class="warn">${rocks.library.error.message}</span>` : ''}<br>` : '')
        + `drawn ${drawn} (by depth ${Object.entries(depths).map(([d, n]) => `${d}:${n}`).join(' ')}) · pool ${pool.used}/${pool.layers}`
        + `${holeBuilder.overflow ? ` · <span class="warn">${holeBuilder.overflow} cut tiles over capacity</span>` : ''}`
        + `${S.lod.freeze ? ' · <span class="warn">LOD frozen</span>' : ''}`;
}

// ── Controls ────────────────────────────────────────────────────────────

/** What the generator had to change to make the shape buildable. */
function showNotes() {
    const notes = resolveControls().notes;
    document.querySelector('#notes').replaceChildren(...notes.map((text) => { const p = document.createElement('p'); p.textContent = text; return p; }));
}

function buildPanelSections() {
    const bind = (o, k, after) => ({ get: () => o[k], set: (v) => { o[k] = v; after?.(); } });
    const holeChanged = () => changeFeature();
    let resolved = resolveControls();
    const featureChanged = () => { changeFeature(); resolved = resolveControls(); panel.refresh(); };
    const values = featureParams();
    const featureSections = generator().sections.map(section => ({
        ...section,
        controls: section.params.map(p => ({ ...p, ...bind(values, p.key, featureChanged), disabled: () => resolved.disabled.has(p.key) })),
    }));
    const sections = [
        { title: 'Feature', open: true, controls: [
            { label: 'Generator', type: 'select', options: FEATURES.map((g, i) => [i, g.label]), get: () => FEATURES.indexOf(generator()),
                set: (i) => { S.feature.generator = FEATURES[i].id; needLandform(); changeFeature(); buildPanelSections(); } },
            { label: 'Site', type: 'select', options: SITES.map((t, i) => [i, t]), get: () => S.site.terrain, set: (i) => { S.site.terrain = i; newSite().catch(fail); } },
        ] },
        ...featureSections,
        { title: 'Rocks', open: S.rocks.rocks > 0, controls: ROCK_PARAMS.map(p => ({ ...p, ...bind(S.rocks, p.key, () => panel.refresh()), disabled: () => p.key !== 'rocks' && !S.rocks.rocks })) },
        { title: 'Landform', open: S.landform.landShape === 1, controls: LANDFORM_PARAMS.map(p => ({
            ...p, ...bind(S.landform, p.key, () => { changeLandform(); panel.refresh(); }), disabled: () => p.key !== 'landShape' && S.landform.landShape === 0,
        })) },
        { title: 'Cut', controls: [
            { label: 'Cut a hole', type: 'toggle', ...bind(S.hole, 'enabled', holeChanged) },
            { label: 'Draw the insert', type: 'toggle', ...bind(S.hole, 'insert') },
            { label: 'Cull to view', type: 'toggle', ...bind(S.hole, 'cull') },
            { label: 'Lattice', type: 'select', options: LATTICES.map(m => [m, `${m} m (from depth ${tree.carveDepth(m / tree.fineMeters)})`]), ...bind(S.hole, 'lattice', featureChanged) },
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
            { label: 'Segment depths', type: 'select', options: [[0, 'by distance'], [1, 'random (test)'], ...Array.from({ length: tree.maxDepth - tree.rootDepth }, (_, i) => [tree.rootDepth + 1 + i, `all at ${tree.rootDepth + 1 + i}`])], ...bind(S.lod, 'depths') },
            { label: 'Coarser at the cut (×)', min: 1, max: 4, ...bind(S.lod, 'rockScale') },
            { label: 'Random seed', min: 1, max: 99, step: 1, digits: 0, ...bind(S.lod, 'randomSeed') },
            { label: 'Changes per batch', min: 1, max: 200, step: 1, digits: 0, ...bind(S.lod, 'batch') },
            { label: 'Freeze selection', type: 'toggle', ...bind(S.lod, 'freeze') },
            { label: 'Meshing (ms / frame)', min: 0.5, max: 30, ...bind(S.gen, 'meshMs') },
            { label: 'Mesh pieces / frame, at most', min: 1, max: 128, step: 1, digits: 0, ...bind(S.gen, 'piecesPerFrame') },
            { label: 'Tiles in flight', min: 1, max: 16, step: 1, digits: 0, ...bind(S.gen, 'maxInFlight') },
        ] },
    ];
    panel = buildPanel(document.querySelector('#panel'), sections);
    showNotes();
}

function buildControls() {
    S.lod.threshold = world.lodThreshold;
    buildPanelSections();
    const actions = document.querySelector('#actions');
    const button = (label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.addEventListener('click', fn); actions.append(b); };
    button('Place under camera', () => placeHole('camera'));
    button('Place at view centre', () => placeHole('view'));
    button('Regenerate tiles', regenerate);
    button('Check mesh', () => (S.rocks.rocks && rocks.library.ready && !shown ? rocks.library.check() : checkInsert()).then(showCheck).catch(fail));
    button('New site', () => newSite().catch(fail));
    const views = document.querySelector('#presets');
    for (const [name, v] of Object.entries(VIEWS)) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = `${v.key} ${v.label}`;
        b.addEventListener('click', () => goTo(name).catch(fail)); views.append(b);
    }
}

/** Every tile and mesh again, from nothing. */
function regenerate() {
    dropFeatures();
    rocks.clear();
    streamer.reset();
    streamer.heights.clear();
    streamer.heightOrder = [];
    changeFeature();
}

function showCheck(c) {
    perf.showMessage(!c ? 'No insert is drawn right now: fly closer.'
        : c.meshes ? `${c.meshes} rock meshes, ${c.triangles.toLocaleString()} triangles, ${c.open} open edges. ${c.open ? 'NOT closed.' : 'Closed.'}`
        : `Depths ${c.depths}: ${c.pieces} pieces, ${c.triangles.toLocaleString()} triangles, ${c.open} open edges inside, ${c.rimEdges} rim edges of ${c.expectedRimEdges}. ${c.ok ? 'Closed.' : 'NOT closed.'}`);
}

async function newSite() {
    status.textContent = `Looking for a site (${SITES[S.site.terrain]})…`;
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

/** Build the current feature's pieces `builds` times at every depth whose tiles are there, with the GPU to itself. */
async function benchInsert({ builds = 3 } = {}) {
    const f = feature;
    if (!f?.hasMesh || !f.cut) { perf.showMessage('No feature with a mesh here.'); return null; }
    perf.showMessage('Benchmarking insert meshing…');
    const result = await exclusive(async () => {
        mesher.cancel();
        await mesher.prepare(f.generator).ready;
        const rows = [];
        for (let depth = f.cut.carveDepth; depth <= tree.maxDepth; depth++) {
            const pieces = f.cut.pieces(f.cut.cutFor(n => n.depth < depth));
            for (const p of pieces) p.grids = f.cut.tilesFor(p);
            if (!pieces.every(p => p.grids.every(g => g.tiles.every(t => pool.has(t.key))))) break;
            const row = { depth, cellM: tree.cellFine(depth) * tree.fineMeters, pieces: pieces.length, triangles: 0, bytes: 0, segments: 0 };
            for (const shell of [0, 1]) {
                const part = pieces.filter(p => p.shell === shell), scope = `bench insert ${depth} ${shell} #${performance.now()}`;
                for (let i = 0; i <= builds; i++) {
                    if (i === 1) profiler.scope = scope;        // the first build warms up
                    const done = mesher.build(f, part);
                    while (mesher.busy) {
                        const encoder = device.createCommandEncoder({ label: 'lab insert bench' });
                        mesher.pump(encoder, Infinity);
                        device.queue.submit([encoder.finish()]);
                        mesher.afterSubmit();
                        await wait(0);
                    }
                    for (const g of (await done).values()) {
                        if (!g) continue;
                        if (i === builds) { row.triangles += g.indexCount / 3; row.bytes += g.bytes; row.segments++; }
                        segmentPool.remove(g);
                    }
                }
                profiler.scope = null;
                await profiler.flush();
                row[shell ? 'shellMs' : 'coreMs'] = profiler.stats({ scope }).reduce((a, p) => a + p.totalMs, 0) / builds;
            }
            row.gpuMs = row.coreMs + row.shellMs;
            rows.push(row);
        }
        return { kind: 'insert', generator: f.generator.id, values: f.values, builds, rows, quantized: profiler.quantized, at: new Date().toISOString() };
    });
    lab.lastResult = lab.lastInsertBench = result;
    perf.showInsertBench(result);
    return result;
}

// ── Checks ──────────────────────────────────────────────────────────────

async function readRanges(buffer, ranges) {
    const size = ranges.reduce((a, r) => a + r[1], 0);
    const read = device.createBuffer({ label: 'lab read', size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = device.createCommandEncoder({ label: 'lab read' });
    let at = 0;
    const starts = ranges.map(([offset, bytes]) => { encoder.copyBufferToBuffer(buffer, offset, read, at, bytes); at += bytes; return at - bytes; });
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const all = read.getMappedRange().slice(0);
    read.destroy();
    return ranges.map(([, bytes], i) => new Uint32Array(all, starts[i], bytes / 4));
}

/**
 * Read the drawn pieces back and check that together they are closed except
 * along the rim, and that the rim has exactly the terrain's edges.
 */
async function checkInsert() {
    const f = feature, drawn = f?.segments, cutNow = f?.cut?.drawn;
    if (!drawn?.length) return null;
    const [vertices, indices] = await Promise.all([
        readRanges(segmentPool.vertices, drawn.map(g => [g.firstVertex * VERTEX_BYTES, g.vertexCount * VERTEX_BYTES])),
        readRanges(segmentPool.indices, drawn.map(g => [g.firstIndex * 2, g.indexCount * 2])),
    ]);
    const result = checkSegments(drawn.map((g, i) => ({ ...g, words: vertices[i], indices: new Uint16Array(indices[i].buffer, indices[i].byteOffset, g.indexCount) })));
    // The hole's outline in cells of the tile each part of it is drawn in. Both sides must agree.
    const tileDepth = (x, y) => {
        for (let d = f.cut.carveDepth; ; d++) if (!cutNow.tiles.has(tree.key(d, Math.floor(x / tree.span(d)), Math.floor(y / tree.span(d))))) return d;
    };
    let expected = 0, uneven = 0;
    for (const e of rimEdges(f.hole)) {
        const middle = (e.from + e.to) / 2, side = o => (e.axis ? tileDepth(middle, e.at + o) : tileDepth(e.at + o, middle));
        if (side(0.5) !== side(-0.5)) uneven++;
        expected += f.hole.latticeFine / tree.cellFine(side(e.inside * 0.5));
    }
    const depths = [...new Set(drawn.map(g => g.depth))].sort((a, b) => a - b).join(' ');
    return { depths, pieces: drawn.length, ...result, openVertices: undefined, expectedRimEdges: expected, uneven, ok: result.open === 0 && uneven === 0 && result.rimEdges === expected };
}

/**
 * Count gap pixels: the scene drawn in 'Cracks' mode from the current camera,
 * where everything that is not a surface is magenta. Look down, so no sky is
 * in view. Returns the number of magenta pixels.
 */
async function countGaps() {
    const { mode } = S.view;
    const width = canvas.width, height = canvas.height;
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const texture = device.createTexture({ label: 'lab crack check', size: [width, height], format: backend.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const buffer = device.createBuffer({ label: 'lab crack check', size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    await new Promise((resolve) => {
        S.view.mode = CRACK_MODE;
        capture = { texture, encode: e => e.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]), done: resolve };
    });
    S.view.mode = mode;
    await buffer.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(buffer.getMappedRange());
    let gaps = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const o = y * bytesPerRow + x * 4; if (px[o + 1] < 60) gaps++; }
    buffer.destroy();
    texture.destroy();
    return gaps;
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
    get profiler() { return profiler; }, get camera() { return camera; }, get selection() { return selection; }, get feature() { return feature; }, get hole() { return feature?.hole ?? null; },
    get mesher() { return mesher; }, get segmentPool() { return segmentPool; }, get shaper() { return shaper; }, get rocks() { return rocks; }, rockSite,
    /** Check that every rock mesh is closed. */
    checkRocks: () => rocks.library.check(), get insert() { return shown; }, get inView() { return inView; }, meshBudget,
    /** Change control values of the generator (by default the current one) and rebuild the feature. */
    setFeature(values = {}, id = S.feature.generator) {
        S.feature.generator = featureById(id).id;
        needLandform();
        const known = new Set(allParams(generator()).map(p => p.key));
        for (const key of Object.keys(values)) if (!known.has(key)) throw new Error(`${id} has no control ${key}`);
        Object.assign(featureParams(), values);
        changeFeature();
        buildPanelSections();
        return resolveControls().notes;
    },
    /** Change the stand-in landform (keys of LANDFORM_PARAMS) and generate the tiles again. */
    setLandform(values = {}) { Object.assign(S.landform, values); changeLandform(); panel?.refresh(); },
    /** Change how the hole is cut (any of S.hole, or centre in fine units). */
    setHole({ centre, ...options } = {}) { Object.assign(S.hole, options); if (centre) holeCentre = centre; changeFeature(); panel?.refresh(); },
    placeHole, goTo, benchGeneration, benchHoleIndex, benchInsert, checkInsert, countGaps,
    /** Wait until nothing is queued, generating or being meshed (e.g. after moving the camera). */
    async settle({ timeoutMs = 30000, quietFrames = 10 } = {}) {
        const end = performance.now() + timeoutMs;
        let quiet = 0;
        while (performance.now() < end && quiet < quietFrames) {
            await wait(50);
            quiet = streamer.queue.length === 0 && streamer.inFlight.size === 0 && !featureDirty && !nextFeature && !landformPending && !shapesLeft && !mesher.busy && rocks.settled && (!feature || feature.error || !tree.holeInside(feature.hole) || feature.cut?.settled) ? quiet + 1 : 0;
        }
        return quiet >= quietFrames;
    },
    regenerate,
}));

start().catch(fail);
