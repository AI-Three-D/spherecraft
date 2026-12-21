// core/world/carve/carveSystem.js
//
// Carved features in the game (docs/terrain-geometry-plan.md, docs/erosion_review/INTEGRATION_PLAN_2026-12-19.md B1):
// the carve lab's machinery (this folder) driven by production's terrain instead of the lab's.
//
// Per feature, as in the lab: a patch tree over the patch it stands in (patchTree.js), its hole and generator
// (carvedFeature.js), measured from the ground the hydrology sampler gives (the game's height function), and its
// cut (insert/segmentCut.js), which decides together the depths of the tiles at the hole and of the insert's
// segments. Each frame, before the terrain's traversal:
//   - the tiles the cut needs are requested from the tile streamer and kept (setCarveTiles);
//   - pieces whose tiles are in the pool are meshed (insert/insertMesher.js, into insert/segmentPool.js);
//   - once a batch is complete, the cut is drawn: its tiles at the hole are pinned in the GPU traversal
//     (QuadtreeGPU.setCarvePins: ancestors split, they stay leaves), the ones with hole cells get index lists
//     (holeIndex.js) the draw list routes them to (TerrainPass.setCarveCuts), and the insert's segments are drawn in
//     the terrain pass (insertDraw.wgsl.js), their rims through the terrain's own vertices.
// Pins, cuts and inserts are written before the traversal is encoded, so all three are of the same frame.
//
// Farther away, where the traversal stops short of the carve depth, the tiles show the feature's uppermost surface:
// tiles coarser than the carve depth on the feature are shaped as they are generated (TileGenerator.tileShapers,
// tileShaper.js shapeGenerated), and the resident ones are made again once the feature is measured. The finer tiles
// stay the plain ground the mesher reads. The hole is cut while its nearest point wants the carve depth (the lab's
// rule); until its cut is drawn, the tiles at the hole are held one depth coarser (pinned), where they are shaped.
//
// Placement: one feature from the URL, ?carve=gorge&carveAt=FACE,U,V (face UV of its centre), with the
// generator's controls by key as the lab takes them (features/index.js readParams); or the export's landmarks
// (?landmarks=1: landmarks.json beside the export's rivers, tools/erosion-oracle/features/landmarks.py): a gorge
// landmark is surveyed and placed as the camera comes within LANDMARK_NEAR_M (landmarks.js), and dropped past
// LANDMARK_FAR_M, its shaped tiles made again. Gorges and cliff bands so far (docs/erosion_review/FEATURE_LIMITS_LOG.md).

import { PatchTree } from './patchTree.js';
import { CarvedFeature } from './carvedFeature.js';
import { featureById, defaultParams } from './features/index.js';
import { rectTouchesHole, rectOverlapsHole } from './hole.js';
import { cubePoint, faceUV } from './patchFrame.js';
import { HoleIndexBuilder } from './holeIndex.js';
import { SegmentPool } from './insert/segmentPool.js';
import { InsertMesher } from './insert/insertMesher.js';
import { buildInsertVertexWGSL, buildInsertFragmentWGSL, INSERT_DRAW_BYTES } from './insertDraw.wgsl.js';
import { packFrame } from './patchFrame.js';
import { createHydrologySampler } from '../hydrology/HydrologyGrid.js';
import { TileShaper } from './tileShaper.js';
import { loadLandmarks, landmarkDistance, densifyPath, surveyDirs, readSurvey, chooseReach, gorgeSpec, cliffSurveyDirs, readCliffSurvey, cliffSpec, riftSpec, formationSpec, cascadeSpec } from './landmarks.js';
import { oracleExportUrl } from '../terrain-generator/planetCutPreview.js';
import { candidatesNear, outcropSurveyDirs, readOutcrops, archSurveyDirs, readArches, readTors, OUTCROP_DEPTH } from './outcrops.js';
import { CUT_SLOTS, PIN_SLOTS, TILE_KIND } from '../../renderer/terrain/draw/terrainDrawList.wgsl.js';

const PIECES_PER_BUILD = 48, PIECES_KEPT = 600, PIECES_PER_FRAME = 10;
/** Patch root depth: the patch a feature's cut works in (4.1 km on the 131 km planet: 2R / 64). */
const ROOT_DEPTH = 6;
/** Until a feature's cut is drawn, its hole's tiles are held one depth coarser than the carve depth from where that depth is wanted at this share of the distance. */
const HOLD_REACH = 0.7;
/** A landmark is placed within this distance of the camera and dropped beyond the second, metres. */
const LANDMARK_NEAR_M = 8000, LANDMARK_FAR_M = 12000;
/** Outcrops (outcrops.js) are placed within this distance of the camera and dropped beyond the second, metres; at most so many candidates surveyed at a time. */
const OUTCROP_NEAR_M = 1800, OUTCROP_FAR_M = 2600, OUTCROP_SURVEY_BATCH = 64;
/** A river fall's rock (features/falls.js) is placed within this distance of the camera and dropped beyond the second, metres. */
const FALLS_NEAR_M = 2500, FALLS_FAR_M = 3500;

const len = a => Math.hypot(a[0], a[1], a[2]);
const norm = a => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };


/** The features asked for in the URL: [{ generator, face, u, v, read }]. */
export function carveSpecsFromSearch(search = globalThis.location?.search ?? '') {
    const q = new URLSearchParams(search);
    const id = q.get('carve'), at = (q.get('carveAt') ?? '').split(',').map(Number);
    if (!id || at.length !== 3 || !at.every(Number.isFinite)) return [];
    return [{ generator: id, face: at[0], u: at[1], v: at[2], read: key => q.get(key) }];
}

/** Whether the URL asks for the rivers' falls (?falls=1: WaterService bakes them; the rock round each lip here). */
export function fallsFromSearch(search = globalThis.location?.search ?? '') {
    return new URLSearchParams(search).get('falls') === '1';
}

/** Whether the URL asks for the common tier of small cliffs (?outcrops=1, outcrops.js). */
export function outcropsFromSearch(search = globalThis.location?.search ?? '') {
    return new URLSearchParams(search).get('outcrops') === '1';
}

/** Whether the URL asks for tors and edges of the hills' rock on convex ground (?tors=1, outcrops.js readTors). */
export function torsFromSearch(search = globalThis.location?.search ?? '') {
    return new URLSearchParams(search).get('tors') === '1';
}

/** Whether the URL asks for arches through narrow ridges (?arches=1, outcrops.js readArches). */
export function archesFromSearch(search = globalThis.location?.search ?? '') {
    return new URLSearchParams(search).get('arches') === '1';
}

/** The export's landmarks file when the URL asks for landmarks (?landmarks=1 with ?oracle=NAME), else null. */
export function landmarkUrlFromSearch(search = globalThis.location?.search ?? '') {
    const q = new URLSearchParams(search);
    if (q.get('landmarks') !== '1' || !q.get('oracle')) return null;
    return new URL('landmarks.json', oracleExportUrl(search)).href;
}

export class CarveSystem {
    constructor({ device, planetConfig, terrainGenerator, tileManager, renderer, engineConfig, specs = carveSpecsFromSearch(), landmarkUrl = landmarkUrlFromSearch(), outcrops = outcropsFromSearch(), arches = archesFromSearch(), tors = torsFromSearch(), falls = fallsFromSearch() }) {
        Object.assign(this, { device, planetConfig, terrainGenerator, tileManager, renderer, engineConfig, specs, landmarkUrl, outcrops, arches, tors, falls });
        this.radius = planetConfig.radius;
        this.heightScale = planetConfig.heightScale;
        this.features = [];             // { spec, tree, feature, preparing }
        this.segments = 128;
        this.stats = { pins: 0, cuts: 0, segments: 0, built: 0, errors: 0, shaped: 0, held: 0 };
        this.lastError = null;
        this._sampler = null;
        this._ready = false;
        this._drawn = [];               // the entries drawn last frame
        this._held = [];                // tiles pinned while no cut is drawn
        this.landmarks = [];
        this._landmarkState = new Map(); // landmark key -> 'planning' | 'placed' | 'none' (no gorge there) | 'failed'
        this._landmarkCheck = -Infinity;
        // Features placed by the ground near the camera, one kind at most per candidate tile: kind -> { survey, read, state }
        this._sites = [
            ...(outcrops ? [{ kind: 'outcrop', survey: outcropSurveyDirs, read: readOutcrops }] : []),
            ...(arches ? [{ kind: 'arch', survey: archSurveyDirs, read: readArches }] : []),
            // ?torDensity= in place of the regions' share (tools: tors at every convex place).
            // ?torDensity= and ?knobDensity= in place of the regions' shares (tools).
            ...(tors ? [{ kind: 'tor', survey: outcropSurveyDirs, read: (c, h, w) => {
                const search = new URLSearchParams(globalThis.location?.search ?? '');
                return readTors(c, h, w, { density: search.has('torDensity') ? Number(search.get('torDensity')) : null, knobDensity: search.has('knobDensity') ? Number(search.get('knobDensity')) : null });
            } }] : []),
        ].map(s => ({ ...s, state: new Map(), busy: false }));   // state: candidate key -> 'surveying' | 'none' | 'placed'
        this._sitesCheck = -Infinity;
        // The water (setWater): its falls, and the sampler of its carved ground (the river channels).
        this._water = null;
        this._fallsState = new Map();    // fall key -> 'placed' | 'none'
        this._fallsCheck = -Infinity;
    }

    get enabled() { return this.specs.length > 0 || !!this.landmarkUrl || this._sites.length > 0 || this.falls; }

    /** The water service (WaterService): its rivers' falls get their rock, and features on rivers read its carved ground. */
    setWater(water) { this._water = water ?? null; }

    /** The rivers' cascades near the camera placed (their rock), far ones dropped; about every second and a half. */
    _updateFalls(cam) {
        const now = performance.now();
        if (!this.falls || !this._water?.cascadesNear || now - this._fallsCheck < 1500) return;
        this._fallsCheck = now;
        const dir = norm(cam), world = { radius: this.radius, fineGrid: this.fineGrid };
        const near = this._water.cascadesNear(dir, FALLS_NEAR_M), wanted = new Set(near.map(c => c.key));
        for (const entry of this.features.filter(e => e.fall && !wanted.has(e.fall))) {
            const c = entry.spec.fallDir, d = Math.acos(Math.min(1, c[0] * dir[0] + c[1] * dir[1] + c[2] * dir[2])) * this.radius;
            if (d > FALLS_FAR_M) { this._drop(entry); this._fallsState.delete(entry.fall); }
        }
        for (const cascade of near) {
            if (this._fallsState.has(cascade.key)) continue;
            // (not before the river field can say where the water is: the rock is placed on the water as drawn)
            if (!this.fieldLevelAt) continue;
            const spec = cascadeSpec({ cascade, world, levelAt: this.fieldLevelAt });
            if (!spec) { this._fallsState.set(cascade.key, 'none'); continue; }
            const entry = this._place({ ...spec, fallDir: cascade.dir });
            entry.fall = cascade.key;
            this.features.push(entry);
            this._fallsState.set(cascade.key, 'placed');
        }
    }

    async initialize() {
        if (!this.enabled) return;
        const device = this.device;
        this.maxDepth = this.tileManager.quadtreeGPU?.maxDepth ?? this.engineConfig?.gpuQuadtree?.maxDepth ?? 11;
        this.segmentPool = new SegmentPool(device);
        const streamer = this.tileManager.tileStreamer;
        // The mesher reads tiles' heights from production's pool (the lab's 'ground': no feature lowers tiles yet).
        this.pool = {
            layerOf: key => { const [d, x, y] = key.split('/').map(Number); return streamer.carveLayerOf(this._face, d, x, y); },
            contentOf: key => { const [d, x, y] = key.split('/').map(Number); return streamer.carveContentOf?.(this._face, d, x, y) ?? 0; },
            views: new Map([['ground', streamer.arrayPool.textures.get('height').createView({ dimension: '2d-array' })]]),
        };
        this.mesher = new InsertMesher(device, { pool: this.pool, segmentPool: this.segmentPool, segments: this.segments });
        const generator = streamer.tileGenerator;
        this.shaper = new TileShaper(device, { pool: { formats: { normal: generator.textureFormats?.normal ?? 'rgba8unorm' } }, size: generator.textureSize, groundSine: true });
        generator.tileShapers.add(this);
        this.insertPins = device.createBuffer({ label: 'carve insert pins', size: PIN_SLOTS * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this._sampler = await createHydrologySampler({ device, terrainGenerator: this.terrainGenerator, eagerCarved: false });
        for (const spec of this.specs) this.features.push(this._place(spec));
        // Rifts not yet: as chasms at random places they read as quarry pits (FEATURE_LIMITS_LOG L17); ?rifts=1 to look.
        // Formations (spires) not yet: lone needles on smooth slopes read as poles (FEATURE_LIMITS_LOG L20); ?spires=1 to look.
        const search = new URLSearchParams(globalThis.location?.search ?? '');
        const kinds = ['gorge', 'cliff', 'slot', ...(search.get('rifts') === '1' ? ['rift'] : []), ...(search.get('spires') === '1' ? ['formation'] : [])];
        if (this.landmarkUrl) this.landmarks = (await loadLandmarks(this.landmarkUrl)).filter(l => kinds.includes(l.kind));
        this._ready = true;
    }

    get fineGrid() { return this.segments * 2 ** this.maxDepth; }

    /**
     * A feature on its patch. spec: { generator, face, u, v, read } (the URL's), or { generator, face, centre (fine
     * units), rootDepth, rootX, rootY, params } (a landmark's, landmarks.js).
     */
    _place(spec) {
        const fineGrid = this.fineGrid, n = 2 ** ROOT_DEPTH;
        const root = spec.rootDepth !== undefined ? { rootDepth: spec.rootDepth, rootX: spec.rootX, rootY: spec.rootY }
            : { rootDepth: ROOT_DEPTH, rootX: Math.min(n - 1, Math.floor(spec.u * n)), rootY: Math.min(n - 1, Math.floor(spec.v * n)) };
        const tree = new PatchTree({ face: spec.face, ...root, maxDepth: this.maxDepth, faceSizeM: 2 * this.radius, segments: this.segments });
        const generator = featureById(spec.generator);
        // a feature cuts only the cells it needs unless asked otherwise (the lab's 'trim', off there by default)
        const read = key => spec.read?.(key) ?? (key === 'trim' ? '1' : undefined);
        const params = spec.params ?? defaultParams(generator, read);
        const feature = new CarvedFeature({ generator, params, centre: spec.centre ?? { x: spec.u * fineGrid, y: spec.v * fineGrid },
            latticeMeters: spec.latticeM ?? (Number(spec.read?.('lattice')) || 8), tree, world: { radius: this.radius, heightScale: this.heightScale } });
        return { spec, tree, feature, preparing: null };
    }

    /** Landmarks near the camera placed, far ones dropped; checked about once a second. */
    _updateLandmarks(cam) {
        const now = performance.now();
        if (!this.landmarks.length || now - this._landmarkCheck < 1000) return;
        this._landmarkCheck = now;
        const dir = norm(cam);
        for (const l of this.landmarks) {
            const d = landmarkDistance(l, dir, this.radius), state = this._landmarkState.get(l.key);
            if (d < LANDMARK_NEAR_M && !state) {
                this._landmarkState.set(l.key, 'planning');
                const world = { radius: this.radius, fineGrid: this.fineGrid };
                (l.kind === 'cliff' ? this._planCliff(l) : l.kind === 'rift'
                    ? Promise.resolve(riftSpec({ dir: l.dirs[0], seed: l.record.seed ?? l.index, world }))
                    : l.kind === 'formation' ? Promise.resolve(formationSpec({ dir: l.dirs[0], record: l.record, world }))
                        : this._planGorge(l)).then(spec => {
                    if (this._landmarkState.get(l.key) !== 'planning') return;
                    if (!spec) { this._landmarkState.set(l.key, 'none'); return; }
                    const entry = this._place(spec);
                    entry.landmark = l.key;
                    this.features.push(entry);
                    this._landmarkState.set(l.key, 'placed');
                }).catch(error => { this._landmarkState.set(l.key, 'failed'); this._fail(error); });
            } else if (d > LANDMARK_FAR_M && state) {
                const entry = this.features.find(e => e.landmark === l.key);
                if (entry) this._drop(entry);
                this._landmarkState.delete(l.key);
            }
        }
    }

    /** Features placed by the ground (outcrops, arches) near the camera surveyed and placed, far ones dropped; about every second and a half. */
    _updateSites(cam) {
        const now = performance.now();
        if (!this._sites.length || now - this._sitesCheck < 1500) return;
        this._sitesCheck = now;
        const dir = norm(cam), world = { fineGrid: this.fineGrid, radius: this.radius, maxDepth: this.maxDepth };
        const near = candidatesNear(dir, OUTCROP_NEAR_M, world), keyOf = c => `${c.face}/${c.x}/${c.y}`;
        const wanted = new Set(near.map(keyOf)), n = 2 ** OUTCROP_DEPTH;
        for (const site of this._sites) {
            for (const entry of this.features.filter(e => e.site === site.kind && !wanted.has(e.siteKey))) {
                const [face, x, y] = entry.siteKey.split('/').map(Number), c = norm(cubePoint(face, (x + 0.5) / n, (y + 0.5) / n));
                if (Math.acos(Math.min(1, c[0] * dir[0] + c[1] * dir[1] + c[2] * dir[2])) * this.radius > OUTCROP_FAR_M) { this._drop(entry); site.state.delete(entry.siteKey); }
            }
            for (const [key, state] of site.state) if (state === 'none' && !wanted.has(key)) site.state.delete(key);
            if (site.busy) continue;
            const todo = near.filter(c => !site.state.has(keyOf(c))).slice(0, OUTCROP_SURVEY_BATCH);
            if (!todo.length) continue;
            for (const c of todo) site.state.set(keyOf(c), 'surveying');
            site.busy = true;
            this._sampler.sampleDirsNatural(site.survey(todo)).then(h => {
                const specs = site.read(todo, h.heights ?? h, world);
                todo.forEach((c, k) => {
                    const key = keyOf(c);
                    if (site.state.get(key) !== 'surveying') return;
                    if (!specs[k]) { site.state.set(key, 'none'); return; }
                    const entry = this._place(specs[k]);
                    Object.assign(entry, { site: site.kind, siteKey: key });
                    this.features.push(entry);
                    site.state.set(key, 'placed');
                });
            }).catch(error => this._fail(error)).finally(() => { site.busy = false; });
        }
    }

    /** A gorge landmark's valley surveyed on the game's ground, and its feature's spec (landmarks.js), or null. */
    async _planGorge(landmark) {
        const R = this.radius, stations = densifyPath(landmark.dirs, R);
        const heights = await this._sampler.sampleDirsNatural(surveyDirs(stations, R));
        const survey = readSurvey(heights.heights ?? heights, stations.length);
        const [first, last] = chooseReach(survey.relief);
        const dirs = [];
        let relief = 0;
        for (let i = first; i <= last; i++) {
            const st = stations[i], o = survey.offset[i] / R;
            dirs.push(norm(st.dir.map((x, k) => x + st.across[k] * o)));
            relief += survey.relief[i] / (last - first + 1);
        }
        return gorgeSpec({ dirs, relief, depthM: landmark.record.depthM ?? 0, world: { radius: R, fineGrid: this.fineGrid }, seed: 1 + (landmark.index % 97) });
    }

    /** A cliff landmark's ground surveyed, and its feature's spec (landmarks.js), or null where nothing is steep. */
    async _planCliff(landmark) {
        const R = this.radius, { dirs, n, step } = cliffSurveyDirs(landmark.dirs[0], R);
        const heights = await this._sampler.sampleDirsNatural(dirs);
        const bed = readCliffSurvey(heights.heights ?? heights, n, step, landmark.record);
        if (!bed) return null;
        return cliffSpec({ centre: landmark.dirs[0], bed, world: { radius: R, fineGrid: this.fineGrid }, seed: 1 + (landmark.index % 97), lengthM: landmark.record.lengthM });
    }

    /** A feature taken away: its segments freed, and the tiles it shaped made again plain. */
    _drop(entry) {
        const { feature: f, tree } = entry;
        this.features = this.features.filter(e => e !== entry);
        f.clear(this.segmentPool);
        entry.holes?.destroy();
        entry.uniforms?.destroy();
        if (!f.cut || entry.empty) return;
        const streamer = this.tileManager.tileStreamer, shaped = (face, depth, x, y) => face === tree.face && TileShaper.shapes(f, tree.tile(depth, x, y));
        streamer.terrainGenerator?.markTerrainInputChanged?.();
        streamer.markTerrainRegionsChanged(shaped);
        streamer.regenerateTiles(shaped);
    }

    /** The feature's ground from the game's height function, at the points it is measured at. */
    async _prepare(entry) {
        const { feature: f, tree } = entry;
        // the points prepare() reads: collect them in a dry run, then sample them all at once
        const points = [];
        f.prepare((x, y) => { points.push([x, y]); return 0; });
        Object.assign(f, { ground: null, cut: null, frame: null, groundSlackM: undefined });
        const dirs = new Float32Array(points.length * 4);
        points.forEach(([x, y], k) => dirs.set([...norm(cubePoint(tree.face, x / tree.fineGrid, y / tree.fineGrid)), 0], k * 4));
        // On a river (falls): the water's carved ground, its channel in it; the carve may not be ready yet.
        let h = null;
        if (f.generator.carvedGround && this._water) {
            const sampler = await this._water.simulationBedSampler();
            for (let tries = 0; !h && tries < 20; tries++) {
                h = await sampler.sampleDirsCarved(dirs);
                if (!h) await new Promise(r => setTimeout(r, 500));
            }
            if (!h) throw new Error('carve: the river carve is not ready');
        } else h = await this._sampler.sampleDirsNatural(dirs);
        const heights = h.heights ?? h;
        const at = new Map(points.map(([x, y], k) => [`${x},${y}`, heights[k]]));
        f.prepare((x, y) => at.get(`${x},${y}`) ?? null);
        if (!f.cut) throw new Error('carve: the feature does not fit its patch');
        // On a river: the natural ground too, on the same grid (the ground the channel's carve took away: falls.js
        // walls put it back with an upright face), and the feature packed again with it.
        if (f.generator.carvedGround && f.generator.withNatural && f.ground) {
            const g = f.ground, nd = new Float32Array(g.width * g.height * 4);
            for (let j = 0; j < g.height; j++) for (let i = 0; i < g.width; i++) {
                const fx = f.centre.x + (g.x + i * g.step) / tree.fineMeters, fy = f.centre.y + (g.y + j * g.step) / tree.fineMeters;
                nd.set([...norm(cubePoint(tree.face, fx / tree.fineGrid, fy / tree.fineGrid)), 0], (j * g.width + i) * 4);
            }
            const nh = await this._sampler.sampleDirsNatural(nd), natural = nh.heights ?? nh;
            f.values = { ...f.values, natural: { x: g.x, y: g.y, step: g.step, width: g.width, height: g.height, data: Float32Array.from(natural, h => h - f.frame.heightM) } };
            f.packed = { table: new Float32Array(1), ...f.generator.pack(f.values) };
        }
        // Measured, nothing to carve here (stepped slopes where no slope is steep enough): no cut, no tiles made again.
        if (!f.hole.mask.some(Boolean)) { entry.empty = true; return; }
        // Tiles from now on are shaped (shapeTile); the ones resident or in flight are made again.
        const streamer = this.tileManager.tileStreamer, shaped = (face, depth, x, y) => face === tree.face && TileShaper.shapes(f, tree.tile(depth, x, y));
        streamer.terrainGenerator?.markTerrainInputChanged?.();
        streamer.markTerrainRegionsChanged(shaped);
        streamer.regenerateTiles(shaped);
    }

    /** A tile just generated (TileGenerator.tileShapers): the features it is coarser than, on it. */
    shapeTile(addr, textures) {
        for (const { feature: f, tree, empty } of this.features) {
            if (f.error || !f.cut || empty || addr.face !== tree.face) continue;
            const t = tree.tile(addr.depth, addr.x, addr.y);
            if (!TileShaper.shapes(f, t)) continue;
            this.shaper.shapeGenerated(f, tree, this.mesher, t, textures, this.heightScale);
            this.stats.shaped++;
        }
    }

    /** Before the terrain's traversal (TerrainModule.compute). */
    update(frame, encoder) {
        if (!this._ready) return;
        const pass = this.renderer.pass;
        const camera = frame?.camera?.position;
        if (!pass || !camera) return;
        const origin = this.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        const cam = [camera.x - origin.x, camera.y - origin.y, camera.z - origin.z];
        // Suspended (benches: the same view with and without its carving): nothing pinned, cut or drawn.
        if (this.suspended) { this._publish([], encoder, cam, []); return; }
        this._updateLandmarks(cam);
        this._updateSites(cam);
        this._updateFalls(cam);
        const drawn = [];
        const wantTiles = [], held = [];
        for (const entry of this.features) {
            const f = entry.feature;
            if (f.error || entry.empty) continue;
            if (!f.ground) {
                entry.preparing ??= this._prepare(entry).catch(error => { f.error = error; this._fail(error); });
                continue;
            }
            const step = this._step(entry, cam, frame);
            if (!step) continue;
            this._face = entry.tree.face;
            for (const t of step.tiles.values()) wantTiles.push({ face: entry.tree.face, depth: t.depth, x: t.x, y: t.y });
            if (f.cut.drawn) {
                for (const t of f.cut.terrainTiles(f.cut.drawn).values()) wantTiles.push({ face: entry.tree.face, depth: t.depth, x: t.x, y: t.y });
                drawn.push(entry);
            } else if (step.hold) {
                for (const t of step.hold) held.push({ face: entry.tree.face, depth: t.depth, x: t.x, y: t.y });
            }
        }
        wantTiles.push(...held);
        this.tileManager.tileStreamer.setCarveTiles(wantTiles);
        this.mesher.pump(encoder, PIECES_PER_FRAME);
        this._publish(drawn, encoder, cam, held);
    }

    _step(entry, cam, frame) {
        const { feature: f, tree } = entry;
        const fine = this._toFine(tree, cam);
        const fov = (frame.camera.fov ?? 60) * Math.PI / 180;
        const height = this.renderer.backend?._viewport?.height ?? this.renderer.backend?.canvas?.height ?? 1080;
        const lod = { lodFactor: height / (2 * Math.tan(fov / 2)), threshold: this.engineConfig?.gpuQuadtree?.lodErrorThreshold ?? 512, quantize: 4 };
        const z = len(cam) - this.radius;
        const distance = fine ? (b => {
            const x = (fine.x - f.centre.x) * tree.fineMeters, y = (fine.y - f.centre.y) * tree.fineMeters;
            const out = (v, a, c) => Math.max(a - v, 0, v - c);
            return Math.hypot(out(x, b.x0, b.x1), out(y, b.y0, b.y1), out(z, b.z0, b.z1));
        }) : () => Infinity;
        f.distanceM = distance(f.cut.whole);
        // The hole is cut while its nearest point wants the carve depth or finer (the lab's rule).
        const carve = f.cut.carveDepth;
        const active = carve === tree.rootDepth || tree.wantsSplit(carve - 1, f.distanceM * (f.cut.drawn ? 0.92 : 1), lod);
        this._dropStale(f);
        const step = f.cut.update({
            wants: (n, split) => tree.wantsSplit(n.depth, distance(n.box) * (split ? 0.88 : 1), lod),
            distance, active, resident: key => this.pool.layerOf(key) >= 0, pieces: f.pieces, budget: 24,
        });
        // Not drawn yet where the traversal may want the carve depth: the tiles at the hole stay at the shaped depth.
        if (!f.cut.drawn && carve > tree.rootDepth && tree.wantsSplit(carve - 1, f.distanceM * HOLD_REACH, lod)) {
            step.hold = tree.touchingAt(f.hole, carve - 1).filter(t => rectOverlapsHole(f.hole, t.x0, t.y0, t.x1, t.y1));
        }
        if (step.changed) {
            for (const p of f.cut.drawn ? f.cut.drawnPieces : []) f.pieces.get(p.key).used = performance.now();
            f.drawnSegments = f.cut.drawn ? f.cut.drawnPieces.map(p => f.pieces.get(p.key).segment).filter(Boolean) : null;
            this._forget(f);
        }
        if (step.missing.length && !this.mesher.busy) {
            this._face = tree.face;
            const ready = step.missing.filter(p => p.grids.every(g => g.tiles.every(t => this.pool.layerOf(t.key) >= 0))).slice(0, PIECES_PER_BUILD);
            if (ready.length) {
                // the tiles' content each piece is meshed against: when one is made again (the river carve arriving,
                // a reshaping), the piece is meshed again. Kept from older ground, two pieces met in a fin of the
                // ground's change along their shared face (2026-12-21: white lines and dashes across falls).
                const content = new Map(ready.map(p => [p.key, this._contentOf(p)]));
                this.mesher.build(f, ready).then(built => {
                    for (const [key, segment] of built ?? []) f.pieces.set(key, { segment, used: performance.now(), content: content.get(key) });
                    this.stats.built += built?.size ?? 0;
                }).catch(error => { f.error = error; this._fail(error); });
            }
        }
        return step;
    }

    /** The tiles' content a piece reads (its grids' tiles), as one string. */
    _contentOf(piece) { return piece.grids.map(g => g.tiles.map(t => this.pool.contentOf(t.key)).join()).join(';'); }

    /** Pieces meshed against tiles that have been made again since: dropped, to be meshed again (not while drawn: a
     * cut is drawn whole; it is replaced when its new pieces are there). About twice a second. */
    _dropStale(f) {
        const now = performance.now();
        if (now - (f.staleCheck ?? 0) < 500 || this.mesher.busy) return;
        f.staleCheck = now;
        const drawn = new Set(f.cut.drawn ? f.cut.drawnPieces.map(p => p.key) : []);
        const byKey = new Map([...(f.cut.drawn ? f.cut.drawnPieces : []), ...(f.cut.batch?.pieces ?? [])].map(p => [p.key, p]));
        const redo = [];
        for (const [key, entry] of f.pieces) {
            const piece = byKey.get(key);
            if (!piece || entry.content === undefined || this._contentOf(piece) === entry.content) continue;
            this.stats.stale = (this.stats.stale ?? 0) + 1;
            if (drawn.has(key)) { redo.push(piece); continue; }
            if (entry.segment) this.segmentPool.remove(entry.segment);
            f.pieces.delete(key);
        }
        // Drawn ones are meshed again and swapped in when ready (their tiles resident), the old segments freed.
        const ready = redo.filter(p => p.grids.every(g => g.tiles.every(t => this.pool.layerOf(t.key) >= 0))).slice(0, PIECES_PER_BUILD);
        if (!ready.length) return;
        const content = new Map(ready.map(p => [p.key, this._contentOf(p)]));
        this.mesher.build(f, ready).then(built => {
            for (const [key, segment] of built ?? []) {
                const old = f.pieces.get(key);
                if (old?.segment) this.segmentPool.remove(old.segment);
                f.pieces.set(key, { segment, used: performance.now(), content: content.get(key) });
            }
            if (f.cut.drawn) f.drawnSegments = f.cut.drawnPieces.map(q => f.pieces.get(q.key)?.segment).filter(Boolean);
            this.stats.built += built?.size ?? 0;
        }).catch(error => { f.error = error; this._fail(error); });
    }

    _forget(f) {
        const inUse = new Set([...(f.cut.drawn ? f.cut.drawnPieces : []), ...(f.cut.batch?.pieces ?? [])].map(p => p.key));
        const idle = [...f.pieces].filter(([key]) => !inUse.has(key)).sort((a, b) => a[1].used - b[1].used);
        for (const [key, p] of idle.slice(0, Math.max(0, idle.length - PIECES_KEPT))) {
            if (p.segment) this.segmentPool.remove(p.segment);
            f.pieces.delete(key);
        }
    }

    _toFine(tree, cam) {
        const n = norm(cam), axis = norm(cubePoint(tree.face, 0.5, 0.5));
        if (n[0] * axis[0] + n[1] * axis[1] + n[2] * axis[2] < 0.5) return null;
        const [u, v] = faceUV(tree.face, n);
        return { x: u * tree.fineGrid, y: v * tree.fineGrid };
    }

    /** The tiles a drawn feature pins (where its hole meets the terrain, at the depths its cut chose), and of them those cut. */
    _pinsOf(entry) {
        const { feature: f } = entry, hole = f.hole;
        const split = t => t.depth < f.cut.carveDepth || f.cut.drawn.tiles.has(t.key);
        const pinned = [...f.cut.terrainTiles(f.cut.drawn).values()].filter(t => rectTouchesHole(hole, t.x0, t.y0, t.x1, t.y1) && !split(t));
        return { pinned, cut: pinned.filter(t => rectOverlapsHole(hole, t.x0, t.y0, t.x1, t.y1)) };
    }

    /** A feature that is not drawn: its hole's tiles held one depth coarser than its carve depth, where they are shaped. */
    _heldOf(entry) {
        const { feature: f, tree } = entry, hole = f.hole;
        return tree.touchingAt(hole, f.cut.carveDepth - 1).filter(t => rectOverlapsHole(hole, t.x0, t.y0, t.x1, t.y1))
            .map(t => ({ face: tree.face, depth: t.depth, x: t.x, y: t.y }));
    }

    /**
     * Pins, cut tiles and inserts of the features whose cuts are ready, nearest first: each is drawn if its pinned tiles
     * are none of those of a feature taken before it (the same tile, or one inside or around it: their depths would
     * contend in the traversal) and the draw list has room for them; else it stays held at its shaped tiles. A cut is
     * never drawn in part: its rims would meet tiles not pinned.
     */
    _publish(drawnEntries, encoder, cam, held = []) {
        const quadtree = this.tileManager.quadtreeGPU, pass = this.renderer.pass;
        const accepted = [], taken = [];
        let cuts = 0, pins = 0;
        const contends = (face, t) => taken.some(o => o.face === face && (t.depth <= o.depth
            ? (o.x >> (o.depth - t.depth)) === t.x && (o.y >> (o.depth - t.depth)) === t.y
            : (t.x >> (t.depth - o.depth)) === o.x && (t.y >> (t.depth - o.depth)) === o.y));
        delete this.stats.overflow;
        for (const entry of [...drawnEntries].sort((a, b) => a.feature.distanceM - b.feature.distanceM)) {
            const { pinned, cut } = this._pinsOf(entry), face = entry.tree.face;
            if (cuts + cut.length > CUT_SLOTS || pins + pinned.length > PIN_SLOTS || pinned.some(t => contends(face, t))) {
                if (cuts + cut.length > CUT_SLOTS || pins + pinned.length > PIN_SLOTS) this.stats.overflow = { cuts: cuts + cut.length, pins: pins + pinned.length };
                held.push(...this._heldOf(entry));
                continue;
            }
            for (const t of pinned) taken.push({ face, depth: t.depth, x: t.x, y: t.y });
            cuts += cut.length;
            pins += pinned.length;
            accepted.push({ entry, pinned, cut });
        }
        if (!accepted.length) {
            if (this._drawn.length) pass.setCarveCuts(null);
            const key = held.map(t => `${t.face}/${t.depth}/${t.x}/${t.y}`).join();
            if (this._drawn.length || key !== this._heldKey) quadtree.setCarvePins(held);
            this._heldKey = key;
            this._drawn = [];
            this.stats.pins = this.stats.cuts = this.stats.segments = this.stats.drawn = 0;
            this.stats.held = held.length;
            return;
        }
        this._heldKey = null;
        const list = [];
        for (const { entry, pinned, cut } of accepted) {
            const { feature: f, tree } = entry;
            // the kept lists only, room for a few tiles to start with (they grow)
            entry.holes ??= new HoleIndexBuilder(this.device, { segments: this.segments, capacity: 8, removed: false, maxMaskCells: entry.feature.hole.width * entry.feature.hole.height });
            if (entry.holes.hole !== f.hole) entry.holes.setHole(f.hole);
            const offsets = entry.holes.update(encoder, cut, tree);
            for (const t of pinned) list.push({ face: tree.face, depth: t.depth, x: t.x, y: t.y, firstIndex: offsets.has(t.key) ? offsets.get(t.key) / 2 : undefined, indexBuffer: entry.holes.kept });
        }
        const tiles = pass.setCarveCuts({ tiles: list });
        quadtree.setCarvePins([...tiles, ...held]);
        const table = new Uint32Array(PIN_SLOTS * 4);
        tiles.forEach((t, k) => table.set([t.face, t.depth, t.x, t.y], k * 4));
        this.device.queue.writeBuffer(this.insertPins, 0, table);
        for (const { entry } of accepted) this._writeInsert(entry, cam, tiles.length);
        this._drawn = accepted.map(a => a.entry);
        this.stats.drawn = accepted.length;
        this.stats.pins = tiles.length;
        this.stats.cuts = cuts;
        this.stats.segments = accepted.reduce((n, a) => n + a.entry.feature.segments.length, 0);
        this.stats.held = held.length;
    }

    _writeInsert(entry, cam, pins) {
        const { hole, frame, tree } = entry.feature;
        entry.uniforms ??= this.device.createBuffer({ label: 'carve insert uniforms', size: INSERT_DRAW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const data = new ArrayBuffer(INSERT_DRAW_BYTES), fl = new Float32Array(data), i = new Int32Array(data), u = new Uint32Array(data);
        fl.set(frame.anchor.map((a, k) => a - cam[k]), 0);
        fl[3] = hole.latticeFine;
        i.set([hole.originX, hole.originY], 4);
        u[6] = pins;
        // the rock's theme; bit 8: the feature's land share is decided (crispLand: turf on rock, a sharp edge)
        u[7] = (entry.feature.values.theme ?? 0) | (entry.feature.generator.crispLand ? 256 : 0);
        fl[8] = tree.fineMeters;
        fl[9] = frame.heightM;
        fl.set([frame.x - hole.originX, frame.y - hole.originY], 10);
        u[12] = tree.face;
        // A feature's own rock colour (formations of sandstone), else 0: the land's.
        fl.set(entry.feature.values.rockColor ?? [0, 0, 0], 13);
        fl.set(packFrame(frame), 16);
        this.device.queue.writeBuffer(entry.uniforms, 0, data);
    }

    /** In the terrain pass, after its tiles (TerrainPass.draw): the drawn features' segments. */
    draw(pass, groups) {
        // (debugHideInserts: the holes cut, the inserts not drawn: what the terrain draws in them; tools)
        if (!this._drawn.length || this.debugHideInserts) return;
        const pipeline = this._pipeline(groups.layouts);
        if (!pipeline) return;
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, groups.frame);
        pass.setBindGroup(1, groups.ground);
        pass.setBindGroup(3, groups.tiles);
        pass.setIndexBuffer(this.segmentPool.indices, 'uint16');
        for (const entry of this._drawn) {
            const f = entry.feature;
            if (!f.segments.length || !entry.uniforms) continue;
            if (entry.groupVersion !== this.segmentPool.version || entry.groupPins !== groups.pinInstances) {
                entry.groupVersion = this.segmentPool.version;
                entry.groupPins = groups.pinInstances;
                entry.group = this.device.createBindGroup({ layout: this._insertLayout, entries: [
                    ...[entry.uniforms, this.segmentPool.vertices, this.segmentPool.records, this.insertPins].map((buffer, binding) => ({ binding, resource: { buffer } })),
                    { binding: 4, resource: groups.pinInstances }] });
            }
            pass.setBindGroup(2, entry.group);
            for (const g of f.segments) this.segmentPool.draw(pass, g);
        }
    }

    _pipeline(layouts) {
        if (this._pipelineReady) return this._pipelineReady;
        if (this._pipelinePending) return null;
        const { device } = this, V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT;
        const stored = { buffer: { type: 'read-only-storage' } };
        this._insertLayout = device.createBindGroupLayout({ label: 'carve insert', entries: [
            { binding: 0, visibility: V | F, buffer: { type: 'uniform' } },
            { binding: 1, visibility: V, ...stored }, { binding: 2, visibility: V, ...stored },
            { binding: 3, visibility: V, ...stored }, { binding: 4, visibility: V, ...stored },
        ] });
        const vertexModule = device.createShaderModule({ label: 'carve insert vertex', code: buildInsertVertexWGSL({ segments: this.segments, maxDepth: this.maxDepth }) });
        // the insert's ground is shaded with the near tiles' own fragment shading (dry, no rain)
        const terrainFragment = this.renderer.pass.fragmentCode(TILE_KIND.NEAR, false, false);
        const fragmentModule = device.createShaderModule({ label: 'carve insert fragment', code: buildInsertFragmentWGSL({ terrainFragment }) });
        const backend = this.renderer.backend;
        this._pipelinePending = device.createRenderPipelineAsync({
            label: 'carve insert',
            layout: device.createPipelineLayout({ bindGroupLayouts: [layouts.frame, layouts.ground, this._insertLayout, layouts.tiles] }),
            vertex: { module: vertexModule, entryPoint: 'vsInsert' },
            fragment: { module: fragmentModule, entryPoint: 'fsInsert', targets: [{ format: backend.sceneFormat || backend.format }] },
            primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
            depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
        }).then(p => { this._pipelineReady = p; }).catch(error => this._fail(error));
        return null;
    }

    afterSubmit() { this.mesher?.afterSubmit(); }

    _fail(error) {
        this.stats.errors++;
        this.lastError = String(error?.message ?? error);
        console.error('[carve]', error);
    }

    destroy() {
        this.tileManager.tileStreamer?.tileGenerator?.tileShapers?.delete(this);
        this.segmentPool?.destroy?.();
        for (const e of this.features) { e.holes?.destroy(); e.uniforms?.destroy(); }
        this.insertPins?.destroy();
    }
}
