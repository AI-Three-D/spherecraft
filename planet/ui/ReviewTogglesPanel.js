// planet/ui/ReviewTogglesPanel.js
//
// The review toggles beside the game (debug sites, rocks, banks, terrain and water
// prototypes, ground look, grass, cloud checks) and their keys. Moved from
// planet/index.html. The keys now arrive through GameInputManager.addKeyListener
// (handleKey) instead of a window listener of their own. D toggles the debug panel
// and the FPS counter (isDebugMode).

import { CLOUD_DETAIL_TIERS } from '../../core/renderer/volumetricClouds/cloudDetailTiers.js';
import { GRASS_THICKNESS_TIERS, grassThicknessIndex, setGrassThickness } from '../../core/renderer/grass/GrassPass.js';
import { FAIR_WEATHER_CLOUD_LOOK } from '../runtimeConfigs.js';
import { TERRAIN_FIX_PROTOTYPES, applyTerrainFixLive, terrainFixIndexOf } from '../terrainFixPrototypes.js';
import { WATER_FIX_PROTOTYPES, applyWaterFixLive, waterFixIndexOf } from '../waterFixPrototypes.js';

/**
 * Bind the review toggle buttons (and show their current state) now; return the key handler.
 * @param {{ getGameEngine: () => object | null }} options
 */
export function createReviewTogglesPanel({ getGameEngine }) {
    const debugPanel = document.getElementById('debug-panel');
    let debugMode = false;

    // Debug sites: the button (or R) flies to the next of a few viewing
    // sites, round and round; Shift+R picks new ones around the camera.
    // Each kind lists its sites nearest the camera; add kinds to
    // DEBUG_SITE_KINDS (today the lake-cell rivers of the default terrain).
    const DEBUG_SITE_COUNT = 4;
    const DEBUG_SITE_KINDS = {
        rivers: {
            // Sites: the rivers nearest the camera, each seen at its middle.
            sites(count) {
                const svc = getGameEngine()?.waterService, L = svc?._lakeCells;
                if (!L) return { sites: [], why: 'Rivers here come with the lake-cell terrain (not with ?lakeCells=0).' };
                const P = L.rivers, st = P?.stats;
                const planner = P ? `planner: ${st.planned} planned ${JSON.stringify(st.byDest)}, no river ${JSON.stringify(st.none)}, failed ${st.failed}` +
                    `${st.lastError ? ` (last: ${st.lastError})` : ''}; ${L.known.size} lakes known, planning ${L.planning ? 'running' : 'idle'}` +
                    `\nlake tables: tiles ${L.table.stats.records} records, ${L.table.stats.evicted} evicted (${L.table.stats.evictedRecent} recent); rivers ${P.table?.stats.records ?? '-'} records, ${P.table?.stats.evicted ?? '-'} evicted`
                    : 'river planner off (waterGraph.rivers.enabled)';
                const recs = [...(svc.riverRecs?.values?.() ?? [])];
                if (!recs.length) return { sites: [], why: `No rivers published yet.\n${planner}` };
                const c = getGameEngine().camera.position, o = getGameEngine().planetConfig.origin ?? { x: 0, y: 0, z: 0 };
                const v = [c.x - o.x, c.y - o.y, c.z - o.z], l = Math.hypot(...v) || 1, R = getGameEngine().planetConfig.radius;
                const mid = r => { const k = Math.floor(r.points.length / r.stride / 2) * r.stride; return (r.points[k] * v[0] + r.points[k + 1] * v[1] + r.points[k + 2] * v[2]) / l; };
                const sorted = [...recs].sort((a, b) => mid(b) - mid(a)), near = sorted.slice(0, count);
                // Always one with a rapid (lakeCellRivers.js _rapids), the nearest.
                const rapid = sorted.find(r => r.rapid);
                if (rapid && !near.includes(rapid)) near[near.length - 1] = rapid;
                return { sites: near.map(rec => ({
                    go() {
                        const index = [...(svc.riverRecs?.values?.() ?? [])].indexOf(rec);
                        if (index < 0) throw new Error('That river is no longer published');
                        window.qtDiag.regional.river(0.5, 150, 300, index);
                    },
                    text: () => {
                        const hw = rec.points[Math.floor(rec.points.length / rec.stride / 2) * rec.stride + 4];
                        return `river ending in ${rec.dest?.kind ?? '?'}, ${(rec.lengthM / 1000).toFixed(1)} km long, about ${Math.round(2 * hw)} m wide` +
                            (rec.rapid ? `, a rapid of ${rec.rapid.dropM.toFixed(0)} m over ${rec.rapid.lengthM.toFixed(0)} m from ${(rec.rapid.startM / 1000).toFixed(1)} km` : '') + ' ' +
                            `(${(Math.acos(Math.min(1, mid(rec))) * R / 1000).toFixed(1)} km from where the sites were picked). ` +
                            `Its water and carve appear once the river field bakes (a few seconds).\n${planner}`;
                    },
                })) };
            },
        },
    };
    const debugTour = { kind: 'rivers', sites: [], i: -1 };
    function debugSiteStep(fresh = false) {
        const box = document.getElementById('river-goto-status');
        const say = (text) => { box.textContent = text; box.style.display = 'block'; console.info(`[Sites] ${text}`); };
        // A new set when asked, when there is none, or when the last one was short and more exist now.
        if (fresh || !debugTour.sites.length || (debugTour.sites.length < DEBUG_SITE_COUNT && debugTour.i + 1 >= debugTour.sites.length)) {
            const found = DEBUG_SITE_KINDS[debugTour.kind].sites(DEBUG_SITE_COUNT);
            if (!found.sites.length) { debugTour.sites = []; return say(found.why); }
            debugTour.sites = found.sites;
            debugTour.i = -1;
        }
        debugTour.i = (debugTour.i + 1) % debugTour.sites.length;
        const site = debugTour.sites[debugTour.i];
        site.go();
        say(`Site ${debugTour.i + 1} of ${debugTour.sites.length}: ${site.text()}`);
    }
    document.getElementById('river-goto').addEventListener('click', () => {
        try { debugSiteStep(false); } catch (err) { console.warn('[Sites]', err); }
    });
    // Debug: rocks in the near simulation, the prototypes in turn (WhitewaterSim.js rockMode).
    const ROCK_MODES = ['steer', 'wall', 'drag'];
    const ROCK_MODE_TEXT = {
        steer: 'steer: solid only in fast (supercritical) water, elsewhere a fixed nudge round them (as before)',
        wall: 'wall: every rock a dome in the solver\'s bed, dry above the water',
        drag: 'drag: every rock holds the water still where it stands in it (soft edges)',
    };
    function rockModeShow() {
        const mode = getGameEngine()?.whitewater?.config?.rockMode ?? 'wall';
        document.getElementById('rock-mode').textContent = `Rocks: ${mode} (Y)`;
        return mode;
    }
    function rockModeStep() {
        const w = getGameEngine()?.whitewater;
        if (!w) { console.warn('[Rocks] the near simulation is not running'); return; }
        const mode = w.setRockMode(ROCK_MODES[(ROCK_MODES.indexOf(w.config.rockMode) + 1) % ROCK_MODES.length]);
        rockModeShow();
        const box = document.getElementById('river-goto-status');
        box.textContent = `Rocks ${ROCK_MODE_TEXT[mode]}. The simulated water refills in a few seconds.`;
        box.style.display = 'block';
        console.info(`[Rocks] ${mode}`);
    }
    document.getElementById('rock-mode').addEventListener('click', () => rockModeStep());
    setInterval(rockModeShow, 2000);

    function bankPreviewShow() {
        const f = getGameEngine()?.riverFieldService;
        const mode = f?.bankPreview ?? 'existing';
        const waiting = f && (f.busy || f._bakedBankPreview !== mode);
        const status = waiting ? (f.lastError && !f.busy ? ' (failed)' : ' (updating)') : '';
        document.getElementById('bank-preview').textContent = `Banks: ${mode === 'wide' ? 'wide taper' : 'existing'}${status} (J)`;
    }
    function bankPreviewStep() {
        const f = getGameEngine()?.riverFieldService;
        if (!f) return;
        f.setBankPreview(f.bankPreview === 'wide' ? 'existing' : 'wide');
        bankPreviewShow();
    }
    document.getElementById('bank-preview').addEventListener('click', bankPreviewStep);
    setInterval(bankPreviewShow, 500);

    // Debug: far-terrain fix prototypes in turn (terrainFixPrototypes.js,
    // TERRAIN_FLAT_TIER_FINDINGS.md). Generator changes regenerate the
    // visible tiles, which takes a few seconds.
    let terrainFixBusy = false;
    function terrainFixShow() {
        const ts = getGameEngine()?.engineConfig?.rendering?.terrainShader;
        if (!ts) return -1;
        const i = terrainFixIndexOf(ts);
        document.getElementById('terrain-fix').textContent = i >= 0
            ? `Terrain fix ${i}: ${TERRAIN_FIX_PROTOTYPES[i].name} (G)`
            : 'Terrain fix: custom (G)';
        return i;
    }
    async function terrainFixStep() {
        if (terrainFixBusy) return;
        terrainFixBusy = true;
        const box = document.getElementById('river-goto-status');
        try {
            const next = (terrainFixShow() + 1) % TERRAIN_FIX_PROTOTYPES.length;
            const { proto, regenerated } = await applyTerrainFixLive(getGameEngine(), next);
            terrainFixShow();
            box.textContent = `Terrain fix ${next} of ${TERRAIN_FIX_PROTOTYPES.length - 1}: ${proto.name}. ${proto.text}.` +
                (regenerated ? ' The tiles regenerate in a few seconds.' : '');
            box.style.display = 'block';
            console.info(`[TerrainFix] ${next}: ${proto.name}`);
        } catch (err) {
            console.warn('[TerrainFix]', err);
        } finally {
            terrainFixBusy = false;
        }
    }
    document.getElementById('terrain-fix').addEventListener('click', () => terrainFixStep());
    setInterval(terrainFixShow, 2000);

    // Debug: the generated ground (groundMaterials.js) with and without the light over the land (TerrainLightMap.js),
    // and the atlas textures of before. The far tiers keep the generated ground's colours.
    const GROUND_LOOKS = ['generated, lit by the land', 'generated, no land light', 'atlas textures (before)'];
    let groundLook = 0;
    function groundLookShow() { document.getElementById('ground-look').textContent = `Ground: ${GROUND_LOOKS[groundLook]} (Shift+G)`; }
    async function groundLookStep() {
        const renderer = getGameEngine()?.renderer?.quadtreeTerrainRenderer;
        if (!renderer?._ground) return;
        const shader = getGameEngine().engineConfig.rendering.terrainShader;
        groundLook = (groundLook + 1) % GROUND_LOOKS.length;
        groundLookShow();
        if (renderer._landLight) renderer._landLight.enabled = groundLook === 0;
        const generated = groundLook < 2;
        if (shader.groundMaterials !== generated) {
            shader.groundMaterials = generated;
            await renderer.rebuildMaterials();
        }
    }
    document.getElementById('ground-look').addEventListener('click', () => groundLookStep());
    setTimeout(groundLookShow, 2000);

    // Debug: grass blades on or off (core/renderer/grass/GrassPass.js). Off, the ground draws the grass canopy alone.
    function grassShow() {
        const grass = getGameEngine()?.renderer?.quadtreeTerrainRenderer?.grass;
        document.getElementById('grass-toggle').textContent = grass ? `Grass blades: ${grass.enabled ? 'on' : 'off'} (B)` : 'Grass blades: unavailable (B)';
    }
    function grassStep() {
        const grass = getGameEngine()?.renderer?.quadtreeTerrainRenderer?.grass;
        if (grass) grass.enabled = !grass.enabled;
        grassShow();
    }
    document.getElementById('grass-toggle').addEventListener('click', () => grassStep());
    setTimeout(grassShow, 2000);

    // Debug: grass blades' width in turn (GRASS_THICKNESS_TIERS): as made, then four steps to about GrassWorks'.
    // Live, per frame; the settings panel shows and chooses the same (GameUI.js).
    function grassThicknessShow() {
        const config = getGameEngine()?.renderer?.quadtreeTerrainRenderer?.grass?.config;
        const i = grassThicknessIndex(config);
        document.getElementById('grass-thickness').textContent = !config ? 'Grass thickness: unavailable (Shift+B)'
            : i >= 0 ? `Grass thickness ${i}: ${GRASS_THICKNESS_TIERS[i].name} (Shift+B)` : 'Grass thickness: custom (Shift+B)';
    }
    function grassThicknessStep() {
        const config = getGameEngine()?.renderer?.quadtreeTerrainRenderer?.grass?.config;
        if (!config) return;
        const i = getGameEngine().ui?.stepGrassThickness?.() ?? setGrassThickness(config);
        const t = GRASS_THICKNESS_TIERS[i];
        grassThicknessShow();
        debugSay(`Grass thickness ${i} of ${GRASS_THICKNESS_TIERS.length - 1}: ${t.name} (${t.near === t.far ? `${t.near}x at every distance` : `${t.near}x near, ${t.far}x by ${t.to} m`}).`, 'GrassThickness');
    }
    document.getElementById('grass-thickness').addEventListener('click', () => grassThicknessStep());
    setInterval(grassThicknessShow, 1000);

    // Debug: sea and far water prototypes in turn (waterFixPrototypes.js,
    // WATER_STATUS.md). Live: no rebuild or regeneration. ?waterFix=N picks
    // one as soon as the water data exists.
    function waterFixShow() {
        const i = waterFixIndexOf(getGameEngine());
        document.getElementById('water-fix').textContent = i >= 0
            ? `Water fix ${i}: ${WATER_FIX_PROTOTYPES[i].name} (H)`
            : (getGameEngine()?.waterGpuData ? 'Water fix: custom (H)' : 'Water fix (H)');
        return i;
    }
    function waterFixStep(index = null) {
        const box = document.getElementById('river-goto-status');
        try {
            const next = index ?? (Math.max(waterFixShow(), 0) + 1) % WATER_FIX_PROTOTYPES.length;
            const proto = applyWaterFixLive(getGameEngine(), next);
            waterFixShow();
            box.textContent = `Water fix ${next} of ${WATER_FIX_PROTOTYPES.length - 1}: ${proto.name}. ${proto.text}.`;
            box.style.display = 'block';
            console.info(`[WaterFix] ${next}: ${proto.name}`);
        } catch (err) {
            console.warn('[WaterFix]', err);
        }
    }
    document.getElementById('water-fix').addEventListener('click', () => waterFixStep());
    setInterval(waterFixShow, 2000);
    {
        const waterFixQuery = new URLSearchParams(location.search).get('waterFix');
        if (waterFixQuery !== null) {
            const waitForWater = setInterval(() => {
                if (!getGameEngine()?.waterGpuData || !getGameEngine().renderer?.terrainModule?.ocean) return;
                clearInterval(waitForWater);
                waterFixStep(Number(waterFixQuery));
            }, 250);
        }
    }

    // Debug: checks from CLOUD_QUALITY_ANALYSIS.md. All act live, no reload.
    function debugSay(text, tag) {
        const box = document.getElementById('river-goto-status');
        box.textContent = text;
        box.style.display = 'block';
        console.info(`[${tag}] ${text}`);
    }

    // 1. Resolution while moving (rendering.adaptive): as configured, toned down, or off (stays at the still ratio).
    const MOTION_RES_MODES = [
        { name: 'as configured', motion: null, fast: null },
        { name: 'toned down', motion: 1.25, fast: 1.1 },
        { name: 'off', motion: 'still', fast: 'still' },
    ];
    let motionResMode = 0;
    let motionResDefaults = null;
    function motionResShow() {
        const q = getGameEngine()?.adaptiveQuality;
        const a = q?.rendering?.adaptive;
        if (!a) return;
        document.getElementById('motion-res').textContent =
            `Res while moving: ${MOTION_RES_MODES[motionResMode].name} ${a.motionPixelRatio.toFixed(2)}/${a.fastMotionPixelRatio.toFixed(2)}, now ${q.pixelRatio.toFixed(2)} (N)`;
    }
    function motionResStep() {
        const a = getGameEngine()?.adaptiveQuality?.rendering?.adaptive;
        if (!a) return;
        motionResDefaults ??= { motion: a.motionPixelRatio, fast: a.fastMotionPixelRatio };
        motionResMode = (motionResMode + 1) % MOTION_RES_MODES.length;
        const m = MOTION_RES_MODES[motionResMode];
        const pick = (v, fallback) => v === 'still' ? a.stationaryPixelRatio : (v ?? fallback);
        a.motionPixelRatio = pick(m.motion, motionResDefaults.motion);
        a.fastMotionPixelRatio = pick(m.fast, motionResDefaults.fast);
        motionResShow();
        debugSay(`Resolution while moving: ${m.name} (${a.motionPixelRatio}, fast ${a.fastMotionPixelRatio}; still ${a.stationaryPixelRatio}).`, 'MotionRes');
    }
    document.getElementById('motion-res').addEventListener('click', motionResStep);
    setInterval(motionResShow, 250);

    // 2. Night look (frontend.nightLook -> tonemap): blue, desaturated night vision and extra exposure.
    const NIGHT_LOOK_MODES = [
        { grade: 0.2, exposure: -0.05, sky: 0.35, clouds: 0.3, name: 'clouds 30 %, sky 35 % (default)' },
        { grade: 0.2, exposure: -0.05, sky: 0.25, clouds: 0.15, name: 'clouds 15 %, sky 25 % (very dark)' },
        { grade: 0.2, exposure: -0.05, sky: 0.5, clouds: 0.6, name: 'clouds 60 %, sky 50 %' },
        { grade: 0.2, exposure: 0, sky: 0.6, clouds: 1, name: 'clouds 100 %, sky 60 % (bright)' },
        { grade: 0, exposure: 0, sky: 1, clouds: 1, name: 'off (plain moonlight everywhere)' },
    ];
    function nightLookIndex() {
        const n = getGameEngine()?.renderer?.nightLook;
        const i = n ? NIGHT_LOOK_MODES.findIndex(m => m.grade === n.grade && m.exposure === n.exposure && m.sky === (n.sky ?? 1) && m.clouds === (n.clouds ?? 1)) : 0;
        return i < 0 ? 0 : i;
    }
    function nightLookShow() {
        document.getElementById('night-look').textContent =
            `Night look: ${NIGHT_LOOK_MODES[nightLookIndex()].name} (Shift+M)`;
    }
    function nightLookStep() {
        const r = getGameEngine()?.renderer;
        if (!r) return;
        const m = NIGHT_LOOK_MODES[(nightLookIndex() + 1) % NIGHT_LOOK_MODES.length];
        r.nightLook = { grade: m.grade, exposure: m.exposure, sky: m.sky, clouds: m.clouds };
        nightLookShow();
        debugSay(`Night look: ${m.name}. Affects the whole frame as the sun sets.`, 'NightLook');
    }
    document.getElementById('night-look').addEventListener('click', nightLookStep);
    setInterval(nightLookShow, 1000);

    // 3. Detail of the clouds: high, medium, low (cirrus only).
    const cloudDetailButton = document.getElementById('cloud-detail');
    const cloudDetails = Object.keys(CLOUD_DETAIL_TIERS);
    function cloudDetailShow() {
        cloudDetailButton.textContent = `Cloud detail: ${window.volumetricClouds?.settings.cloudDetail ?? '-'} (Shift+L)`;
    }
    function cloudDetailStep() {
        const clouds = window.volumetricClouds;
        if (!clouds) return;
        const s = clouds.settings;
        s.cloudDetail = cloudDetails[(cloudDetails.indexOf(s.cloudDetail) + 1) % cloudDetails.length];
        clouds.resetHistory();
        cloudDetailShow();
        debugSay(`Cloud detail: ${s.cloudDetail}.`, 'CloudDetail');
    }
    cloudDetailButton.addEventListener('click', cloudDetailStep);
    setInterval(cloudDetailShow, 1000);

    const cloudHistoryButton = document.getElementById('cloud-history');
    function cloudHistoryShow() {
        const on = window.volumetricClouds?.settings.reprojection;
        cloudHistoryButton.textContent = `Cloud reprojection: ${on ? 'on' : 'off'} (U)`;
    }
    function toggleCloudHistory() {
        const clouds = window.volumetricClouds;
        if (!clouds) return;
        clouds.settings.reprojection = !clouds.settings.reprojection;
        clouds.resetHistory();
        cloudHistoryShow();
    }
    cloudHistoryButton.addEventListener('click', toggleCloudHistory);
    setInterval(cloudHistoryShow, 1000);

    // 4. Sunset colour on clouds (VolumetricCloudsModule settings.sunsetDepth): extra atmospheric depth
    // for a low sun's light. 1 is this planet's physical (thin) air.
    const SUNSET_MODES = [
        { depth: FAIR_WEATHER_CLOUD_LOOK.sunsetDepth, alt: FAIR_WEATHER_CLOUD_LOOK.sunsetAltitudeScale,
            light: FAIR_WEATHER_CLOUD_LOOK.twilightCloudLight, name: 'peach twilight (default)' },
        { depth: 7, alt: 0.35, light: 0, name: 'warm twilight (previous)' },
        { depth: 10, alt: 0.35, light: 0, name: 'strong red (previous lab pick)' },
        { depth: 7, alt: 1, light: 0, name: 'deeper, physical altitude' },
        { depth: 1, alt: 1, light: 0, name: 'physical, thin air' },
    ];
    function sunsetIndex() {
        const st = window.volumetricClouds?.settings;
        const i = SUNSET_MODES.findIndex(m => m.depth === st?.sunsetDepth && m.alt === st?.sunsetAltitudeScale
            && m.light === st?.twilightCloudLight);
        return i < 0 ? 0 : i;
    }
    function sunsetShow() {
        document.getElementById('sunset-depth').textContent =
            `Sunset colour: ${SUNSET_MODES[sunsetIndex()].name} (Shift+N)`;
    }
    function sunsetStep() {
        const s = window.volumetricClouds?.settings;
        if (!s) return;
        const m = SUNSET_MODES[(sunsetIndex() + 1) % SUNSET_MODES.length];
        s.sunsetDepth = m.depth;
        s.sunsetAltitudeScale = m.alt;
        s.twilightCloudLight = m.light;
        sunsetShow();
        debugSay(`Sunset colour on clouds: ${m.name}.`, 'Sunset');
    }
    document.getElementById('sunset-depth').addEventListener('click', sunsetStep);
    setInterval(sunsetShow, 1000);

    // 5. Which light makes the night glow on the clouds, and whether the moon light follows your horizon.
    const CLOUD_LIGHT_MODES = ['sun + moon', 'no moon', 'no sun'];
    let cloudLightMode = 0;
    function cloudLightsWrap() {
        const vc = window.volumetricClouds;
        if (!vc || vc._debugLightsWrapped) return;
        // The frontend sets both illuminances every frame, then calls update(); zero one just before.
        const update = vc.update.bind(vc);
        vc.update = (frame) => {
            if (cloudLightMode === 1) vc.moonIlluminance = 0;
            if (cloudLightMode === 2) vc.sunIlluminance = 0;
            return update(frame);
        };
        vc._debugLightsWrapped = true;
    }
    function cloudLightsShow() {
        const el = document.getElementById('cloud-lights');
        const lc = getGameEngine()?.renderer?.lightingController;
        const cam = getGameEngine()?.renderer?.camera?.position;
        const ss = getGameEngine()?.starSystem;
        let moon = '';
        if (lc && cam && ss?.getMoonInfo) {
            // The moon as seen from the camera (what the moon disc uses) against the moon light the
            // lighting controller hands to clouds and terrain.
            const info = ss.getMoonInfo({ x: cam.x, y: cam.y, z: cam.z });
            const elev = info.elevation * 180 / Math.PI;
            const night = (lc.getSunVisibility?.() ?? 1) < 0.25;
            // The controller's own "moon is up" decision (gates the moon light).
            const lit = !!lc.isMoonVisible?.();
            const where = `moon ${Math.abs(elev).toFixed(0)}° ${elev >= 0 ? 'above' : 'below'} you`;
            moon = !night ? ` · day, ${where}`
                : ` · moon light ${lit ? 'ON' : 'off'}, ${where}${lit !== info.isAboveHorizon ? ' ← WRONG' : ''}`;
        }
        el.textContent = `Cloud lights: ${CLOUD_LIGHT_MODES[cloudLightMode]}${moon} (M)`;
    }
    function cloudLightsStep() {
        if (!window.volumetricClouds) return;
        cloudLightsWrap();
        cloudLightMode = (cloudLightMode + 1) % CLOUD_LIGHT_MODES.length;
        cloudLightsShow();
        debugSay(`Clouds lit by: ${CLOUD_LIGHT_MODES[cloudLightMode]}. Terrain and sky are unchanged.`, 'CloudLights');
    }
    document.getElementById('cloud-lights').addEventListener('click', cloudLightsStep);
    setInterval(cloudLightsShow, 500);

    function handleKey(e) {
        if (e.key.toLowerCase() === 'd') {
            debugMode = !debugMode;
            debugPanel.style.display = debugMode ? 'block' : 'none';
        }
        // Debug: fly to the next viewing site (Shift: new sites around here).
        if (e.key.toLowerCase() === 'r' && !e.repeat && !e.target?.closest?.('input, textarea')) {
            try { debugSiteStep(e.shiftKey); } catch (err) { console.warn('[Sites]', err); }
        }
        // Debug: rocks in the near simulation, the next prototype.
        if (e.key.toLowerCase() === 'y' && !e.repeat && !e.target?.closest?.('input, textarea')) {
            try { rockModeStep(); } catch (err) { console.warn('[Rocks]', err); }
        }
        if (e.key.toLowerCase() === 'j' && !e.repeat && !e.target?.closest?.('input, textarea')) {
            try { bankPreviewStep(); } catch (err) { console.warn('[Banks]', err); }
        }
        // Debug: far-terrain fix prototypes, the next one.
        if (e.key.toLowerCase() === 'g' && !e.repeat && !e.target?.closest?.('input, textarea')) {
            (e.shiftKey ? groundLookStep : terrainFixStep)();
        }
        // Debug: grass blades on or off.
        if (e.key.toLowerCase() === 'b' && !e.repeat && !e.shiftKey && !e.target?.closest?.('input, textarea')) {
            grassStep();
        }
        // Debug: grass blades' width, the next step.
        if (e.key.toLowerCase() === 'b' && !e.repeat && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.target?.closest?.('input, textarea')) {
            grassThicknessStep();
        }
        // Debug: sea and far water prototypes, the next one.
        if (e.key.toLowerCase() === 'h' && !e.repeat && !e.target?.closest?.('input, textarea')) {
            waterFixStep();
        }
        // Debug: checks from CLOUD_QUALITY_ANALYSIS.md.
        if (!e.repeat && !e.target?.closest?.('input, textarea')) {
            const k = e.key.toLowerCase();
            if (k === 'n') (e.shiftKey ? sunsetStep : motionResStep)();
            if (k === 'l' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) cloudDetailStep();
            if (k === 'u' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) toggleCloudHistory();
            if (k === 'm') (e.shiftKey ? nightLookStep : cloudLightsStep)();
        }
        // Debug: freeze or resume the day-night cycle.
        if (e.key.toLowerCase() === 't' && !e.repeat && getGameEngine()?.setDayNightFrozen) {
            const frozen = getGameEngine().setDayNightFrozen();
            console.info(`[Time] day-night cycle ${frozen ? 'frozen' : 'running'}`);
        }
    }

    return { handleKey, isDebugMode: () => debugMode };
}
