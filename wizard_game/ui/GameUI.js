// js/ui/GameUI.js
import { MidNearDebugPanel } from '../../tools/MidNearDebugPanel.js';
import { clamp01 } from '../../shared/math/index.js';
import { createAdaptiveQualityConfig } from '../../core/AdaptiveQuality.js';
import { GRASS_THICKNESS_TIERS, grassThicknessIndex, setGrassThickness } from '../../core/renderer/grass/GrassPass.js';
import { FOREST_DENSITY_TIERS } from '../../core/renderer/forest/ForestPass.js';
import { BiomeTour } from './BiomeTour.js';

/**
 * Manages the in-game UI elements including HUD, crash screen, and debug controls.
 */
export class GameUI {
    constructor() {
        this.uiElement = null;
        this._hudContent = null;
        this._debugToggleButton = null;
        this.crashScreen = null;
        this.debugControls = null;
        this.engine = null;
        this._surfaceRegenTimer = null;
        this._midNearPanel = null;
    }

    _downloadJSON(filename, data) {
        const blob = new Blob([JSON.stringify(data, null, 2)], {
            type: 'application/json'
        });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    _buildPostprocessingExportData() {
        const pp = this.engine?.renderer?.postProcessing;
        if (!pp) return null;

        const data = {
            _doc: 'Post-processing parameters. Exported from the in-game debug panel.',
            enabled: pp.enabled !== false,
            exposure: pp.exposure ?? 1.0,
        };

        if (pp.bloomPass) {
            data.bloom = {
                enabled: pp.bloomPass.enabled !== false,
                threshold: pp.bloomPass.threshold,
                knee: pp.bloomPass.knee,
                intensity: pp.bloomPass.intensity,
                blendFactor: pp.bloomPass.blendFactor,
            };
        }

        if (pp.distortionPass) {
            data.distortion = {
                enabled: pp.distortionPass.enabled !== false,
                strength: pp.distortionPass.strength,
            };
        }

        return data;
    }

    /**
     * Initialize all UI elements and attach them to the DOM.
     */
    setup(engine = null) {
        this.engine = engine;
        this._createMainUI();
        this._createSettings();
        this._createCrashScreen();
        this._createDebugControls();
        this._createMidNearPanel();
    }

    _createMidNearPanel() {
        this._midNearPanel = new MidNearDebugPanel({ rebuildDelay: 200 });

        const tryAttach = () => {
            const streamer = this.engine?.renderer?.assetStreamer;
            if (!streamer) {
                setTimeout(tryAttach, 500);
                return;
            }
            const lodCtrl = streamer.getLODController();
            if (!lodCtrl) {
                setTimeout(tryAttach, 500);
                return;
            }
            this._midNearPanel.attach(
                lodCtrl,
                (opts) => streamer.rebuildMidNearPipelines(opts),
                (enabled) => streamer.setMidNearRenderingEnabled(enabled)
            );
        };
        tryAttach();
    }

    /**
     * Create the main HUD overlay.
     */
    _createMainUI() {
        const style = document.createElement('style');
        style.textContent = `
            #game-ui { position:fixed; inset:0 auto 0 0; z-index:100; color:#ecf5f5; font:14px system-ui,sans-serif; pointer-events:none; }
            #settings-toggle { position:fixed; top:16px; left:16px; z-index:102; pointer-events:auto; }
            #game-settings { position:absolute; top:0; left:0; width:min(340px, 100vw); height:100dvh; box-sizing:border-box; overflow:auto; padding:68px 20px 24px; background:rgba(15,25,30,.94); box-shadow:0 8px 32px #0006; pointer-events:auto; }
            #game-settings[hidden] { display:none; }
            #game-settings h1 { font-size:22px; margin:0 0 20px; }
            #game-settings h2 { font-size:12px; letter-spacing:.1em; text-transform:uppercase; color:#9ab3b9; margin:24px 0 12px; }
            #game-settings label { display:flex; justify-content:space-between; align-items:center; gap:12px; margin:10px 0; }
            #game-settings .row { display:flex; justify-content:space-between; align-items:center; gap:12px; min-height:36px; }
            #game-settings .row button { flex:none; }
            #game-settings select, #game-settings input[type=number] { width:130px; box-sizing:border-box; }
            #game-ui button, #game-settings select, #game-settings input[type=number] { color:#ecf5f5; background:#23383e; border:1px solid #526d73; border-radius:6px; padding:7px 9px; font:inherit; }
            #game-ui button { cursor:pointer; }
            #game-settings input[type=checkbox] { accent-color:#8ed5c5; }
            #game-settings .note { color:#a8bec2; font-size:12px; line-height:1.45; }
            #game-hud { position:fixed; top:16px; right:16px; display:flex; flex-direction:column; align-items:flex-end; gap:5px; color:white; text-shadow:0 1px 5px #000; font:600 13px system-ui,sans-serif; pointer-events:none; }
            #game-hud span { background:#101c24a8; border-radius:5px; padding:5px 8px; }
            #game-hud [data-hud="camera"] { font-family:monospace; white-space:pre-line; }
            #game-hud [data-hud="camera"]:empty { display:none; }
        `;
        document.head.appendChild(style);
        this._uiStyle = style;
        const ui = document.createElement('div');
        ui.id = 'game-ui';
        ui.innerHTML = `
            <button id="settings-toggle" type="button" aria-expanded="true" aria-controls="game-settings">Hide settings</button>
            <div id="game-hud">
                <span data-hud="detail"></span>
                <span data-hud="fps"></span>
                <span data-hud="camera"></span>
                <span data-hud="weather"></span>
                <span data-hud="grass"></span>
            </div>
        `;
        document.body.appendChild(ui);
        this.uiElement = ui;
        this._hudContent = ui.querySelector('#game-hud');
    }

    _createSettings() {
        if (!this.engine) return;
        const settings = document.createElement('aside');
        settings.id = 'game-settings';
        settings.innerHTML = `
            <h1>Settings</h1>
            <h2>Weather</h2>
            <label>Weather <select id="weather-preview"><option value="auto">Automatic</option></select></label>
            <div class="row">
                <span id="weather-preview-status" class="note"></span>
                <button id="weather-next-variant" type="button" title="Another form of the same weather">Next variation</button>
            </div>
            <h2>Cloud detail</h2>
            <label>Detail level <select id="detail-preset"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="custom" disabled>Custom</option></select></label>
            <div class="note">Presets set cloud rendering and the options below. Changes are applied immediately.</div>
            <label>God rays <input type="checkbox" data-feature="godRays"></label>
            <label>Mountain clouds <input type="checkbox" data-feature="mountainClouds"></label>
            <label>Ground mist <input type="checkbox" data-feature="localMist"></label>
            <label>Cloud reprojection <input type="checkbox" data-feature="reprojection"></label>
            <div class="note">Low uses cirrus only. Enabling a volumetric effect switches to a custom medium tier.</div>
            <h2>Grass</h2>
            <label>Blade thickness <select id="grass-thickness-setting" style="width:170px">${GRASS_THICKNESS_TIERS.map((t, i) => `<option value="${i}">${i}: ${t.name}</option>`).join('')}<option value="-1" disabled>Custom</option></select></label>
            <div class="row">
                <span id="grass-thickness-status" class="note"></span>
                <button id="grass-thickness-next" type="button" title="Next thickness (Shift+B)">Next</button>
            </div>
            <h2>Forest</h2>
            <label>Density <select id="forest-density-setting" style="width:170px">${FOREST_DENSITY_TIERS.map((t, i) => `<option value="${i}">${t.name} (${t.scale}×)</option>`).join('')}<option value="-1" disabled>Custom</option></select></label>
            <div class="note" id="forest-density-status"></div>
            <h2>Forest floor tour</h2>
            <label>Biome <select id="biome-tour-biome" style="width:170px"></select></label>
            <div class="row">
                <span id="biome-tour-status" class="note">Places with this forest; the mock forest stands in for trees.</span>
                <button id="biome-tour-next" type="button" title="Next place (P); next biome (Shift+P)">Next place</button>
            </div>
            <h2>On-screen display</h2>
            <label>Detail level <input type="checkbox" data-display="detail" checked></label>
            <label>FPS <input type="checkbox" data-display="fps" checked></label>
            <label>Weather <input type="checkbox" data-display="weather" checked></label>
            <label>Grass thickness <input type="checkbox" data-display="grass" checked></label>
            <h2>Performance</h2>
            <label>Active FPS cap <select id="max-fps-setting"><option value="0">Unlimited</option><option value="30">30 FPS</option><option value="60">60 FPS</option><option value="90">90 FPS</option><option value="120">120 FPS</option></select></label>
            <label>Adaptive power saving <input id="adaptive-quality-enabled" type="checkbox"></label>
            <label>FPS when still <input id="stationary-fps-setting" type="number" min="1" max="240" step="1"></label>
            <label>Stillness delay (ms) <input id="stationary-delay-setting" type="number" min="0" max="5000" step="50"></label>
            <label>Resolution when still <input id="stationary-pixel-ratio-setting" type="number" min="0.25" max="2" step="0.05"></label>
            <label>Resolution in motion <input id="motion-pixel-ratio-setting" type="number" min="0.25" max="2" step="0.05"></label>
            <label>Resolution in fast motion <input id="fast-pixel-ratio-setting" type="number" min="0.25" max="2" step="0.05"></label>
            <div id="adaptive-quality-status" class="note"></div>
            <h2>Advanced</h2><button id="debug-toggle-btn" type="button">Debug controls</button>
        `;
        this.uiElement.appendChild(settings);
        this._debugToggleButton = settings.querySelector('#debug-toggle-btn');
        const toggle = this.uiElement.querySelector('#settings-toggle');
        toggle.addEventListener('click', () => {
            settings.hidden = !settings.hidden;
            toggle.textContent = settings.hidden ? 'Settings' : 'Hide settings';
            toggle.setAttribute('aria-expanded', String(!settings.hidden));
            if (settings.hidden && this.debugControls) this.debugControls.style.display = 'none';
        });
        settings.addEventListener('keydown', event => event.stopPropagation());
        const weather = this.engine.renderer?.weatherController;
        const weatherSelect = settings.querySelector('#weather-preview');
        this._weatherPreviewStatus = settings.querySelector('#weather-preview-status');
        weatherSelect.disabled = !weather?.config.enabled;
        for (const effect of Object.values(weather?.effects ?? {})) {
            const option = document.createElement('option');
            option.value = effect.name;
            option.textContent = effect.label;
            weatherSelect.appendChild(option);
        }
        weatherSelect.value = weather?.getWeatherPreview().selected ?? 'auto';
        weatherSelect.addEventListener('change', () => weather?.setWeatherPreview(weatherSelect.value));
        const nextVariant = settings.querySelector('#weather-next-variant');
        nextVariant.disabled = !weather?.config.enabled;
        nextVariant.addEventListener('click', () => weather?.nextVariant(weather.config.previewTransitionSeconds));
        const clouds = this.engine.renderer?.volumetricClouds;
        const preset = settings.querySelector('#detail-preset');
        const features = [...settings.querySelectorAll('[data-feature]')];
        const presets = {
            low: { cloudDetail:'low', godRays:false, mountainClouds:false, localMist:false, reprojection:false },
            medium: { cloudDetail:'medium', godRays:true, mountainClouds:true, localMist:true, reprojection:true },
            high: { cloudDetail:'high', godRays:true, mountainClouds:true, localMist:true, reprojection:true },
        };
        const sync = () => {
            if (!clouds) return;
            const s = clouds.settings;
            for (const input of features) input.checked = !!s[input.dataset.feature];
            preset.value = clouds.enabled
                ? Object.keys(presets).find(key => Object.entries(presets[key]).every(([k,v]) => s[k] === v)) ?? 'custom'
                : 'custom';
            this._detailLabel = preset.value;
        };
        preset.disabled = !clouds;
        for (const input of features) input.disabled = !clouds;
        preset.addEventListener('change', () => {
            if (!clouds || !presets[preset.value]) return;
            Object.assign(clouds.settings, presets[preset.value]);
            clouds.enabled = true;
            clouds.resetHistory();
            sync();
        });
        for (const input of features) input.addEventListener('change', () => {
            const s = clouds.settings;
            if (s.cloudDetail === 'low' && input.checked) s.cloudDetail = 'medium';
            s[input.dataset.feature] = input.checked;
            clouds.enabled = true;
            clouds.resetHistory();
            sync();
        });
        this._syncDetailSettings = () => { if (!settings.contains(document.activeElement)) sync(); };
        sync();
        for (const input of settings.querySelectorAll('[data-display]')) input.addEventListener('change', () => {
            this._hudContent.querySelector(`[data-hud="${input.dataset.display}"]`).hidden = !input.checked;
        });
        const fpsSelect = settings.querySelector('#max-fps-setting');
        const rendering = this.engine.engineConfig.rendering;
        if (![...fpsSelect.options].some(option => Number(option.value) === rendering.maxFps)) {
            fpsSelect.add(new Option(`${rendering.maxFps} FPS`, String(rendering.maxFps)));
        }
        fpsSelect.value = String(rendering.maxFps);
        fpsSelect.addEventListener('change', () => { rendering.maxFps = Number(fpsSelect.value); });
        const enabled = settings.querySelector('#adaptive-quality-enabled');
        enabled.checked = rendering.adaptive.enabled;
        enabled.addEventListener('change', () => { rendering.adaptive.enabled = enabled.checked; });
        for (const [id, key] of [
            ['stationary-fps-setting', 'stationaryFps'], ['stationary-delay-setting', 'stationaryDelayMs'],
            ['stationary-pixel-ratio-setting', 'stationaryPixelRatio'], ['motion-pixel-ratio-setting', 'motionPixelRatio'],
            ['fast-pixel-ratio-setting', 'fastMotionPixelRatio'],
        ]) {
            const input = settings.querySelector(`#${id}`);
            input.value = String(rendering.adaptive[key]);
            input.addEventListener('change', () => {
                if (input.checkValidity()) rendering.adaptive = createAdaptiveQualityConfig({ ...rendering.adaptive, [key]: input.valueAsNumber });
                else input.value = String(rendering.adaptive[key]);
            });
        }
        this._adaptiveQualityStatus = settings.querySelector('#adaptive-quality-status');
        // Grass blades' width (GRASS_THICKNESS_TIERS), to compare live: chosen here, stepped by Next or Shift+B.
        const thickness = settings.querySelector('#grass-thickness-setting');
        const thicknessStatus = settings.querySelector('#grass-thickness-status');
        const grassConfig = () => this.engine?.renderer?.quadtreeTerrainRenderer?.grass?.config ?? null;
        thickness.addEventListener('change', () => {
            const config = grassConfig();
            if (config && Number(thickness.value) >= 0) setGrassThickness(config, Number(thickness.value));
            this._syncGrassThickness();
        });
        settings.querySelector('#grass-thickness-next').addEventListener('click', () => this.stepGrassThickness());
        this._syncGrassThickness = () => {
            const config = grassConfig();
            const i = grassThicknessIndex(config);
            const t = config?.thickness;
            thickness.disabled = !config;
            if (document.activeElement !== thickness) thickness.value = String(i);
            thicknessStatus.textContent = !t ? 'Grass unavailable'
                : t.near === t.far ? `${t.near.toFixed(2)}× at every distance. Shift+B steps.`
                    : `${t.near.toFixed(2)}× near, ${t.far.toFixed(2)}× by ${t.to} m. Shift+B steps.`;
            this._grassLabel = !config ? '' : `Grass: ${i >= 0 ? `${i} ${GRASS_THICKNESS_TIERS[i].name}` : 'custom'}`;
        };
        this._syncGrassThickness();
        // The forest's density (ForestPass.setDensity, FOREST_DENSITY_TIERS): every stand's cover scaled, live.
        const density = settings.querySelector('#forest-density-setting');
        const densityStatus = settings.querySelector('#forest-density-status');
        const forest = () => this.engine?.renderer?.quadtreeTerrainRenderer?.forest ?? null;
        density.addEventListener('change', () => {
            const t = FOREST_DENSITY_TIERS[Number(density.value)];
            if (t && forest()) forest().setDensity(t.scale);
            this._syncForestDensity();
        });
        this._syncForestDensity = () => {
            const f = forest();
            density.disabled = !f;
            const i = f ? FOREST_DENSITY_TIERS.findIndex(t => Math.abs(t.scale - f.density) < 1e-3) : -1;
            if (document.activeElement !== density) density.value = String(i);
            densityStatus.textContent = !f ? 'Forest unavailable (start with ?forest=1)'
                : `Every stand's canopy cover × ${f.density}. Any value 0.05-2: gameEngine.renderer.quadtreeTerrainRenderer.forest.setDensity(x).`;
        };
        this._syncForestDensity();
        // The forest tour (BiomeTour.js): an ecosystem chosen here, its places in turn by Next place or P (Shift+P: the next
        // ecosystem).
        const tourStatus = settings.querySelector('#biome-tour-status');
        const tourBiome = settings.querySelector('#biome-tour-biome');
        this.biomeTour = new BiomeTour(this.engine, text => { tourStatus.textContent = text; });
        const fillBiomes = () => {
            const biomes = this.biomeTour.biomes;
            if (tourBiome.options.length === biomes.length) return;
            tourBiome.innerHTML = biomes.map((b, i) => `<option value="${i}">${b.id}</option>`).join('');
        };
        this._syncBiomeTour = () => {
            fillBiomes();
            if (document.activeElement !== tourBiome) tourBiome.value = String(this.biomeTour.biome);
        };
        this._syncBiomeTour();
        tourBiome.addEventListener('change', () => this.biomeTour.choose(Number(tourBiome.value)).then(() => this._syncBiomeTour()));
        settings.querySelector('#biome-tour-next').addEventListener('click', () => this.stepBiomeTour(false));
    }

    /** The forest tour's next place, or with nextBiome the next ecosystem's first (BiomeTour.js). */
    stepBiomeTour(nextBiome = false) {
        if (!this.biomeTour) return;
        (nextBiome ? this.biomeTour.nextBiome() : this.biomeTour.next()).then(() => this._syncBiomeTour?.());
        this._syncBiomeTour?.();
    }

    /** The next grass blade thickness (GRASS_THICKNESS_TIERS); returns its index, or -1 without grass. */
    stepGrassThickness() {
        const config = this.engine?.renderer?.quadtreeTerrainRenderer?.grass?.config;
        if (!config) return -1;
        const i = setGrassThickness(config);
        this._syncGrassThickness?.();
        return i;
    }

    /**
     * Create the crash screen overlay.
     */
    _createCrashScreen() {
        const crashScreen = document.createElement('div');
        crashScreen.id = 'crash-screen';
        crashScreen.style.cssText = `
            position: absolute;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            color: red;
            font-family: monospace;
            font-size: 48px;
            font-weight: bold;
            display: none;
            z-index: 200;
            text-shadow: 2px 2px 4px black;
        `;
        crashScreen.textContent = 'CRASHED!';
        document.body.appendChild(crashScreen);
        this.crashScreen = crashScreen;
    }

    /**
     * Create the debug controls panel.
     */
    _createDebugControls() {
        const debugControls = document.createElement('div');
        debugControls.id = 'debug-controls';
        debugControls.style.cssText = `
        display: none;
        pointer-events: auto;
        color: white;
        font-family: Georgia, "Times New Roman", serif;
        font-size: 12px;
        background:
            linear-gradient(180deg, rgba(80, 126, 149, 0.22), rgba(8, 18, 28, 0.84)),
            rgba(4, 10, 18, 0.82);
        padding: 12px;
        border-radius: 18px;
        border: 1px solid rgba(170, 220, 242, 0.28);
        box-shadow:
            inset 0 1px 0 rgba(255,255,255,0.15),
            0 16px 40px rgba(0,0,0,0.28);
        z-index: 1000;
        max-width: min(380px, calc(100vw - 20px));
        max-height: calc(100vh - 80px);
        overflow-y: auto;
        overflow-x: hidden;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
    `;
        debugControls.innerHTML = this._getDebugControlsHTML();
        this.uiElement?.querySelector('#game-settings')?.appendChild(debugControls);
        this.debugControls = debugControls;

        this._debugToggleButton?.addEventListener('click', () => {
            const nextVisible = debugControls.style.display === 'none';
            debugControls.style.display = nextVisible ? 'block' : 'none';
            this._debugToggleButton.textContent = nextVisible ? 'Hide Debug' : 'Debug Controls';
        });

        this._bindTerrainDebugControls();
        this._bindSurfaceControls();
        this._bindTeleportControls();
        this._createPostProcessPanel();
    }

    /**
     * Get the HTML content for debug controls.
     * @returns {string}
     */
    _getDebugControlsHTML() {
        return `
            <div style="margin-bottom: 5px; letter-spacing: 0.08em;"><strong>DEBUG CONTROLS</strong></div>
            <div>0: Normal terrain</div>
            <div>1: Continental mask</div>
            <div>2: Plate boundaries</div>
            <div>3: Mountains</div>
            <div>4: Volcanoes</div>
            <div>5: Craters</div>
            <div>6: Basic noise</div>
            <div>7: FBM noise</div>
            <div>8: Voronoi</div>
            <div>9: Raw height</div>
            <div>25: Splat grid + raw weight</div>
            <div>26: Splat biomeA</div>
            <div>27: Splat biomeB</div>
            <div>28: Raw tile category</div>
            <div>29: Splat pair-change mask</div>
            <div>30: Raw height</div>
            <div>31: Splat raw weight</div>
            <div>32: Splat bilinear-valid mask</div>
            <div>33: Fallback / stitch risk</div>
            <div>34: Atlas bleed risk</div>
            <div>84: Force-union base micro</div>
            <div>85: Force-union pre-light albedo</div>
            <div>86: Current micro vs union delta</div>
            <div style="margin-top: 5px; color: #9affcf;">Current: <span id="debug-mode-display">0 (Normal)</span></div>
            <div style="display: flex; gap: 6px; align-items: center; margin-top: 6px;">
                <button id="terrain-debug-prev-btn" style="font-size: 11px;">Prev</button>
                <input id="terrain-debug-mode-input" type="number" min="0" step="1" value="0" style="width: 56px; font-size: 11px;" />
                <button id="terrain-debug-apply-btn" style="font-size: 11px;">Apply</button>
                <button id="terrain-debug-next-btn" style="font-size: 11px;">Next</button>
            </div>
            <div style="margin-top: 8px; border-top: 1px solid #444; padding-top: 6px;">
                <div style="font-weight: bold; margin-bottom: 4px;">SURFACE (TILES)</div>
                <div style="display: grid; grid-template-columns: 1fr auto; gap: 4px 8px; align-items: center;">
                    <label for="surface-rock-min">Rock min</label>
                    <span id="surface-rock-min-value">0.05</span>
                    <input id="surface-rock-min" type="range" min="0" max="0.6" step="0.01" />

                    <label for="surface-rock-max">Rock max</label>
                    <span id="surface-rock-max-value">0.25</span>
                    <input id="surface-rock-max" type="range" min="0" max="0.8" step="0.01" />

                    <label for="surface-rock-slope-start">Slope start</label>
                    <span id="surface-rock-slope-start-value">0.25</span>
                    <input id="surface-rock-slope-start" type="range" min="0" max="1" step="0.01" />

                    <label for="surface-rock-slope-full">Slope full</label>
                    <span id="surface-rock-slope-full-value">0.60</span>
                    <input id="surface-rock-slope-full" type="range" min="0" max="1" step="0.01" />
                </div>
                <div style="display: flex; gap: 8px; margin-top: 6px; align-items: center;">
                    <label style="display: flex; align-items: center; gap: 4px;">
                        <input type="checkbox" id="surface-auto-regen" checked />
                        Auto regen
                    </label>
                    <button id="surface-apply-btn" style="font-size: 11px;">Apply</button>
                    <button id="surface-regen-btn" style="font-size: 11px;">Regenerate</button>
                </div>
            </div>
            <div style="margin-top: 8px; border-top: 1px solid #444; padding-top: 6px;">
                <div style="font-weight: bold; margin-bottom: 4px;">TELEPORT</div>
                <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 6px;">
                    <button data-teleport-lat="90" data-teleport-lon="0" style="font-size: 11px;">North Pole</button>
                    <button data-teleport-lat="-90" data-teleport-lon="0" style="font-size: 11px;">South Pole</button>
                </div>
                <div style="font-size: 11px; margin-bottom: 4px;">Equator</div>
                <div style="display: grid; grid-template-columns: repeat(4, auto); gap: 4px 6px; margin-bottom: 6px;">
                    <button data-teleport-lat="0" data-teleport-lon="0" style="font-size: 11px;">0</button>
                    <button data-teleport-lat="0" data-teleport-lon="90" style="font-size: 11px;">90E</button>
                    <button data-teleport-lat="0" data-teleport-lon="180" style="font-size: 11px;">180</button>
                    <button data-teleport-lat="0" data-teleport-lon="-90" style="font-size: 11px;">90W</button>
                </div>
                <div style="font-size: 11px; margin-bottom: 4px;">+45 Latitude</div>
                <div style="display: grid; grid-template-columns: repeat(4, auto); gap: 4px 6px; margin-bottom: 6px;">
                    <button data-teleport-lat="45" data-teleport-lon="0" style="font-size: 11px;">0</button>
                    <button data-teleport-lat="45" data-teleport-lon="90" style="font-size: 11px;">90E</button>
                    <button data-teleport-lat="45" data-teleport-lon="180" style="font-size: 11px;">180</button>
                    <button data-teleport-lat="45" data-teleport-lon="-90" style="font-size: 11px;">90W</button>
                </div>
                <div style="font-size: 11px; margin-bottom: 4px;">-45 Latitude</div>
                <div style="display: grid; grid-template-columns: repeat(4, auto); gap: 4px 6px;">
                    <button data-teleport-lat="-45" data-teleport-lon="0" style="font-size: 11px;">0</button>
                    <button data-teleport-lat="-45" data-teleport-lon="90" style="font-size: 11px;">90E</button>
                    <button data-teleport-lat="-45" data-teleport-lon="180" style="font-size: 11px;">180</button>
                    <button data-teleport-lat="-45" data-teleport-lon="-90" style="font-size: 11px;">90W</button>
                </div>
            </div>
        `;
    }

    _bindSurfaceControls() {
        const panel = this.debugControls;
        if (!panel) return;

        const defaults = this._getSurfaceDefaults();
        const controls = [
            { id: 'surface-rock-min', valueId: 'surface-rock-min-value', key: 'rockCoverageMin', value: defaults.rockCoverageMin },
            { id: 'surface-rock-max', valueId: 'surface-rock-max-value', key: 'rockCoverageMax', value: defaults.rockCoverageMax },
            { id: 'surface-rock-slope-start', valueId: 'surface-rock-slope-start-value', key: 'rockSlopeStart', value: defaults.rockSlopeStart },
            { id: 'surface-rock-slope-full', valueId: 'surface-rock-slope-full-value', key: 'rockSlopeFull', value: defaults.rockSlopeFull }
        ];

        const autoRegen = panel.querySelector('#surface-auto-regen');
        const applyBtn = panel.querySelector('#surface-apply-btn');
        const regenBtn = panel.querySelector('#surface-regen-btn');

        const updateDisplay = (ctrl, value) => {
            const label = panel.querySelector(`#${ctrl.valueId}`);
            if (label) label.textContent = Number(value).toFixed(2);
        };

        const applyParams = (regenerate = false) => {
            if (!this.engine?.applySurfaceParams) return;
            const params = {};
            for (const ctrl of controls) {
                const input = panel.querySelector(`#${ctrl.id}`);
                if (!input) continue;
                params[ctrl.key] = parseFloat(input.value);
            }
            this.engine.applySurfaceParams(params, { regenerate });
        };

        const scheduleRegen = () => {
            if (!autoRegen?.checked) return;
            if (this._surfaceRegenTimer) {
                clearTimeout(this._surfaceRegenTimer);
            }
            this._surfaceRegenTimer = setTimeout(() => {
                applyParams(true);
            }, 250);
        };

        for (const ctrl of controls) {
            const input = panel.querySelector(`#${ctrl.id}`);
            if (!input) continue;
            input.value = String(ctrl.value);
            updateDisplay(ctrl, ctrl.value);
            input.addEventListener('input', () => {
                updateDisplay(ctrl, input.value);
                applyParams(false);
                scheduleRegen();
            });
        }

        applyBtn?.addEventListener('click', () => applyParams(false));
        regenBtn?.addEventListener('click', () => applyParams(true));
    }

    _getSurfaceDefaults() {
        const surface = this.engine?.planetConfig?.terrainGeneration?.surface;
        return {
            rockCoverageMin: surface?.rockCoverageMin ?? 0.05,
            rockCoverageMax: surface?.rockCoverageMax ?? 0.25,
            rockSlopeStart: surface?.rockSlopeStart ?? 0.25,
            rockSlopeFull: surface?.rockSlopeFull ?? 0.6
        };
    }

    _bindTeleportControls() {
        const panel = this.debugControls;
        if (!panel) return;

        const buttons = panel.querySelectorAll('[data-teleport-lat]');
        buttons.forEach((btn) => {
            btn.addEventListener('click', () => {
                const lat = parseFloat(btn.getAttribute('data-teleport-lat'));
                const lon = parseFloat(btn.getAttribute('data-teleport-lon'));
                if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
                this.engine?.teleportToLatLon?.(lat, lon);
            });
        });
    }

    _bindTerrainDebugControls() {
        const panel = this.debugControls;
        if (!panel) return;

        const input = panel.querySelector('#terrain-debug-mode-input');
        const applyBtn = panel.querySelector('#terrain-debug-apply-btn');
        const prevBtn = panel.querySelector('#terrain-debug-prev-btn');
        const nextBtn = panel.querySelector('#terrain-debug-next-btn');

        const getCurrentMode = () => this.engine?.engineConfig?.debug?.terrainFragmentDebugMode ?? 0;

        const applyMode = async (mode) => {
            const nextMode = Math.max(0, Math.floor(Number(mode) || 0));
            if (input) input.value = String(nextMode);
            await this.engine?.setTerrainDebugMode?.(nextMode);
        };

        if (input) {
            input.value = String(getCurrentMode());
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    applyMode(input.value);
                }
            });
        }

        applyBtn?.addEventListener('click', () => applyMode(input?.value));
        prevBtn?.addEventListener('click', () => applyMode(getCurrentMode() - 1));
        nextBtn?.addEventListener('click', () => applyMode(getCurrentMode() + 1));
    }

    /**
     * Update the main HUD with current game state.
     * @param {Object} params
     * @param {number} params.fps - Current frames per second
     * @param {string} params.cameraMode - 'follow' or 'manual'
     * @param {Object} params.shipState - Spaceship state from spaceship.getState()
     * @param {Object|null} params.zoneInfo - Altitude zone info or null
     * @param {Object|null} params.perfHud - Terrain streaming perf snapshot from
     *   QuadtreeTileManager.getPerfHudSnapshot(), or null before the first tick
     * @param {Object|null} params.camera - { position, target, up } of the view camera
     */
    update({ fps, camera }) {
        const weather = this.engine?.renderer?.weatherController;
        if (this._weatherPreviewStatus && weather?.config.enabled) {
            const { target, progress } = weather.getWeatherPreview();
            const variant = weather.variantName;
            const label = `${weather.effects[target]?.label ?? target}${variant ? `: ${variant.toLowerCase()}` : ''}`;
            this._weatherPreviewStatus.textContent = progress < 1
                ? `Transitioning to ${label} · ${Math.floor(progress * 100)}%`
                : label;
        }
        const quality = this.engine?.adaptiveQuality?.state;
        if (quality && this._adaptiveQualityStatus) {
            const cap = quality.maxFps > 0 ? `${quality.maxFps} FPS cap` : 'Unlimited FPS';
            this._adaptiveQualityStatus.textContent = `${quality.mode} · ${cap} · resolution ${quality.pixelRatio.toFixed(2)}`;
        }
        if (!this._hudContent) return;
        this._syncDetailSettings?.();

        this._hudContent.querySelector('[data-hud="detail"]').textContent = this._detailLabel ? this._detailLabel.toUpperCase() : 'CUSTOM';
        this._hudContent.querySelector('[data-hud="fps"]').textContent = `${Number(fps || 0).toFixed(0)} FPS`;
        this._hudContent.querySelector('[data-hud="camera"]').textContent = this._buildCameraInfo(camera);
        const target = weather?.getWeatherPreview().target;
        this._hudContent.querySelector('[data-hud="weather"]').textContent = weather?.effects[target]?.label ?? target ?? 'Weather unavailable';
        this._syncGrassThickness?.();
        this._syncForestDensity?.();
        this._syncBiomeTour?.();
        this._hudContent.querySelector('[data-hud="grass"]').textContent = this._grassLabel ?? '';
    }

    _buildCameraInfo(camera) {
        if (!camera?.position || !camera?.target) return '';
        const formatVector = ({ x, y, z }) => `${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}`;
        return `Position: ${formatVector(camera.position)}\nLook at: ${formatVector(camera.target)}`;
    }

    // Phase 0 terrain-streaming instrumentation (SphereCraft_Optimization_
    // Implementation_Plan.md §0) — surfaces GPU fence count, queue depth and
    // tile-pool pressure the audit asked to expose "in the normal debug HUD".
    // Renders nothing until the first diagnostics tick has produced a snapshot.
    _buildPerfInfo(perfHud) {
        if (!perfHud) return '';
        const p = perfHud.pressure;
        const rtr = p?.stageLatency?.requestToResident;
        const latencyStr = rtr && rtr.count > 0
            ? `p50 ${rtr.p50.toFixed(0)} / p95 ${rtr.p95.toFixed(0)} / p99 ${rtr.p99.toFixed(0)} ms`
            : 'n/a';
        const amp = p?.requestAmplification;
        return `
            <div style="${this._buildInfoCardStyle()}">
                <strong style="color:#d9f8ff; letter-spacing:0.1em;">TERRAIN PERF</strong><br>
                <div style="font-size: 10px; line-height: 1.5; color: #d7e8ef; margin-top: 6px; font-family: monospace;">
                    fences ${perfHud.gpu.inFlight} (max ${perfHud.gpu.fencesMax})<br>
                    queue ${perfHud.queue.pending} pending / ${perfHud.queue.active} active<br>
                    pool ${perfHud.pool.used}/${perfHud.pool.capacity} (free ${p?.tilePoolFree ?? 'n/a'})<br>
                    copies ${perfHud.pendingCopies} pending<br>
                    resident latency ${latencyStr}<br>
                    amplification ${amp !== null && amp !== undefined ? amp.toFixed(2) : 'n/a'} | wasted ${p?.wastedGenerations ?? 0}<br>
                    refinement ${p?.refinementQueueDepth ?? 0} pending / ${p?.refinementQueueActive ?? 0} active
                </div>
            </div>
        `;
    }

    _buildFPSInfo(fps) {
        return `
            <div style="
                font-family: Georgia, 'Times New Roman', serif;
                font-size: 11px;
                color: #bcefff;
                text-align: right;
                letter-spacing: 0.12em;
                text-transform: uppercase;
                margin-bottom: 8px;
                text-shadow: 0 1px 3px rgba(0,0,0,0.45);
            ">
                FPS: ${fps.toFixed(1)}
            </div>
        `;
    }

    _buildControlsInfo(cameraMode) {
        if (cameraMode === 'character') {
            return `
                <div style="${this._buildInfoCardStyle()}">
                    <strong style="color:#d9f8ff; letter-spacing:0.1em;">WIZARD</strong><br>
                    <div style="font-size: 10px; line-height: 1.45; color: #d7e8ef; margin-top: 6px;">
                        WASD: Move | Shift: Run | Click: Move To<br>
                        Right Drag: Turn | Left Drag: Orbit<br>
                        Wheel: Zoom | V: Free Cam
                    </div>
                </div>
            `;
        }

        if (cameraMode === 'follow') {
            return `
                <div style="${this._buildInfoCardStyle()}">
                    <strong style="color:#d9f8ff; letter-spacing:0.1em;">FLIGHT MODE</strong><br>
                    <div style="font-size: 10px; line-height: 1.45; color: #d7e8ef; margin-top: 6px;">
                        W/S: Throttle | A/D: Turn<br>
                        Z/X: Pitch | Q/E: Vertical<br>
                        Mouse Drag: Orbit Camera<br>
                        Wheel: Zoom | V: Free Cam
                    </div>
                </div>
            `;
        }

        return `
            <div style="${this._buildInfoCardStyle()}">
                <strong style="color:#d9f8ff; letter-spacing:0.1em;">FREE CAMERA</strong><br>
                <div style="font-size: 10px; line-height: 1.45; color: #d7e8ef; margin-top: 6px;">
                    WASD: Move | QE: Up/Down<br>
                    Shift: Fast | Drag: Look<br>
                    V: Follow Mode
                </div>
            </div>
        `;
    }

    _buildVitalsInfo(playerStatus) {
        if (!playerStatus) return '';

        const healthRatio = clamp01(playerStatus.healthRatio ?? 0);
        const staminaRatio = clamp01(playerStatus.staminaRatio ?? 0);
        const hungerRatio = clamp01(playerStatus.hungerRatio ?? 0);
        const temperatureRatio = clamp01(playerStatus.temperatureRatio ?? 0.5);

        const healthBar = this._buildVialBar('Health', playerStatus.health, playerStatus.maxHealth, healthRatio, {
            fill: playerStatus.isDown
                ? 'linear-gradient(90deg, rgba(110,110,110,0.85), rgba(160,160,160,0.55))'
                : healthRatio > 0.6
                    ? 'linear-gradient(90deg, rgba(94, 25, 32, 0.95), rgba(235, 74, 84, 0.85))'
                    : healthRatio > 0.3
                        ? 'linear-gradient(90deg, rgba(110, 42, 26, 0.95), rgba(230, 136, 70, 0.85))'
                        : 'linear-gradient(90deg, rgba(84, 12, 18, 0.98), rgba(190, 28, 45, 0.9))',
            accent: '#ffd7d9',
            caption: playerStatus.isDown ? 'Down' : 'Life force',
        });
        const staminaBar = this._buildVialBar('Stamina', playerStatus.stamina, playerStatus.maxStamina, staminaRatio, {
            fill: playerStatus.isExhausted
                ? 'linear-gradient(90deg, rgba(88, 92, 98, 0.88), rgba(154, 161, 170, 0.65))'
                : 'linear-gradient(90deg, rgba(34, 113, 112, 0.96), rgba(61, 225, 206, 0.88))',
            accent: '#dcfffa',
            caption: playerStatus.isExhausted ? 'Exhausted' : (playerStatus.isSprinting ? 'Burning fast' : 'Recovering'),
        });
        const hungerBar = this._buildVialBar('Hunger', playerStatus.hunger, playerStatus.maxHunger, hungerRatio, {
            fill: 'linear-gradient(90deg, rgba(100, 66, 14, 0.95), rgba(232, 183, 64, 0.88))',
            accent: '#fff1c2',
            caption: hungerRatio < 0.25 ? 'Starving' : 'Fed',
        });
        const temperatureBar = this._buildVialBar(
            'Temperature',
            playerStatus.temperature,
            playerStatus.maxTemperature,
            temperatureRatio,
            this._getTemperatureBarStyle(temperatureRatio)
        );

        return `
            <div style="
                background:
                    radial-gradient(circle at top left, rgba(171, 232, 255, 0.16), transparent 42%),
                    linear-gradient(180deg, rgba(30, 53, 69, 0.54), rgba(6, 14, 24, 0.8));
                border: 1px solid rgba(170, 220, 242, 0.24);
                border-radius: 24px;
                padding: 14px 16px 12px;
                box-shadow:
                    inset 0 1px 0 rgba(255,255,255,0.22),
                    0 18px 38px rgba(0,0,0,0.28);
                backdrop-filter: blur(10px);
            ">
                <div style="
                    font-family: Georgia, 'Times New Roman', serif;
                    font-size: 11px;
                    letter-spacing: 0.14em;
                    text-transform: uppercase;
                    color: #e4f7ff;
                    text-align: right;
                    margin-bottom: 10px;
                ">
                    Wizard Vitals
                </div>
                ${healthBar}
                ${staminaBar}
                ${hungerBar}
                ${temperatureBar}
                <div style="
                    margin-top: 10px;
                    font-family: Georgia, 'Times New Roman', serif;
                    font-size: 11px;
                    line-height: 1.45;
                    color: #dbeff7;
                    text-align: right;
                ">
                    <span style="color: ${playerStatus.isDown ? '#ff8f8f' : '#bdefff'};">${playerStatus.statusText ?? 'Ready'}</span><br>
                    Threats nearby: ${playerStatus.activeThreats ?? 0}
                </div>
            </div>
        `;
    }

    _buildCharacterInfo(playerStatus) {
        if (!playerStatus) return '';

        return `
            <div style="${this._buildInfoCardStyle()}">
                <strong style="color:#d9f8ff; letter-spacing:0.1em;">STATE</strong><br>
                <div style="font-size: 10px; line-height: 1.45; color: #d7e8ef; margin-top: 6px;">
                    Motion: <span style="color:${playerStatus.isSprinting ? '#8ffff1' : '#bdefff'};">${playerStatus.isSprinting ? 'Running' : 'Ready'}</span><br>
                    Condition: <span style="color:${playerStatus.isDown ? '#ff8f8f' : '#f3fbff'};">${playerStatus.statusText ?? 'Ready'}</span>
                </div>
            </div>
        `;
    }

    _buildFlightInfo(shipState) {
        return `
            <div style="${this._buildInfoCardStyle()}">
                <strong style="color:#d9f8ff; letter-spacing:0.1em;">SHIP</strong><br>
                <div style="font-size: 10px; line-height: 1.45; color: #d7e8ef; margin-top: 6px;">
                    Speed: <span style="color: #bdefff;">${shipState.speed.toFixed(1)}</span><br>
                    Pos: ${shipState.position.x.toFixed(0)}, ${shipState.position.y.toFixed(0)}, ${shipState.position.z.toFixed(0)}
                </div>
            </div>
        `;
    }

    _buildAltitudeInfo(zoneInfo) {
        if (!zoneInfo) return '';

        return `
            <div style="${this._buildInfoCardStyle()}">
                <strong style="color:#d9f8ff; letter-spacing:0.1em;">PLANET</strong><br>
                <div style="font-size: 10px; line-height: 1.45; color: #d7e8ef; margin-top: 6px;">
                    Altitude: <span style="color: #bdefff;">${zoneInfo.altitude.toFixed(0)}m</span><br>
                    Zone: <span style="color: #fff2a8;">${zoneInfo.zone.toUpperCase()}</span><br>
                    Horizon: ${zoneInfo.horizonDistance.toFixed(0)}m<br>
                    Terrain: ${(zoneInfo.terrainBlend * 100).toFixed(0)}%<br>
                    Orbital: ${(zoneInfo.orbitalBlend * 100).toFixed(0)}%
                </div>
            </div>
        `;
    }

    _buildInfoCardStyle() {
        return `
            margin-top: 8px;
            background:
                linear-gradient(180deg, rgba(24, 46, 62, 0.55), rgba(5, 12, 20, 0.72));
            border: 1px solid rgba(170, 220, 242, 0.22);
            border-radius: 18px;
            padding: 10px 14px;
            font-family: Georgia, 'Times New Roman', serif;
            box-shadow:
                inset 0 1px 0 rgba(255,255,255,0.16),
                0 12px 30px rgba(0,0,0,0.22);
        `;
    }

    _buildVialBar(label, value, maxValue, ratio, style) {
        const safeMax = Math.max(1, maxValue ?? 1);
        const safeValue = Math.max(0, Math.min(safeMax, value ?? safeMax));
        const fillWidth = clamp01(Number(ratio) || 0) * 100;
        const widthCss = fillWidth > 0 ? `calc(${fillWidth.toFixed(1)}% - 4px)` : '0';
        return `
            <div style="margin-bottom: 8px;">
                <div style="
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    margin-bottom: 4px;
                    font-family: Georgia, 'Times New Roman', serif;
                    font-size: 11px;
                    letter-spacing: 0.08em;
                    text-transform: uppercase;
                    color: #edf9ff;
                ">
                    <span>${label}</span>
                    <span style="color:#c7eaf5;">${safeValue.toFixed(0)} / ${safeMax.toFixed(0)}</span>
                </div>
                <div style="
                    position: relative;
                    height: 18px;
                    overflow: hidden;
                    border-radius: 999px;
                    border: 1px solid rgba(222, 245, 255, 0.32);
                    background:
                        linear-gradient(180deg, rgba(255,255,255,0.18), rgba(255,255,255,0.03)),
                        rgba(7, 16, 24, 0.72);
                    box-shadow:
                        inset 0 2px 4px rgba(255,255,255,0.08),
                        inset 0 -6px 12px rgba(0,0,0,0.22);
                ">
                    <div style="
                        position: absolute;
                        inset: 2px auto 2px 2px;
                        width: ${widthCss};
                        min-width: ${fillWidth > 0 ? '10px' : '0'};
                        border-radius: 999px;
                        background: ${style.fill};
                        box-shadow:
                            inset 0 1px 0 rgba(255,255,255,0.35),
                            0 0 16px rgba(0,0,0,0.18);
                    "></div>
                    <div style="
                        position: absolute;
                        top: 3px;
                        left: 8px;
                        right: 8px;
                        height: 4px;
                        border-radius: 999px;
                        background: linear-gradient(90deg, rgba(255,255,255,0.34), rgba(255,255,255,0.04));
                    "></div>
                    <div style="
                        position: absolute;
                        inset: 0;
                        border-radius: 999px;
                        box-shadow: inset 0 0 0 1px rgba(255,255,255,0.08);
                    "></div>
                </div>
                <div style="
                    font-size: 10px;
                    color:${style.accent};
                    text-align:right;
                    margin-top: 3px;
                    font-family: Georgia, 'Times New Roman', serif;
                ">
                    ${style.caption ?? ''}
                </div>
            </div>
        `;
    }

    _getTemperatureBarStyle(ratio) {
        let fill = 'linear-gradient(90deg, rgba(41, 171, 123, 0.96), rgba(103, 229, 149, 0.88))';
        let accent = '#dbffe9';
        let caption = 'Stable';

        if (ratio < 0.5) {
            if (ratio < 0.2) {
                fill = 'linear-gradient(90deg, rgba(18, 74, 162, 0.98), rgba(77, 164, 255, 0.88))';
                accent = '#d2ebff';
                caption = 'Freezing';
            } else {
                fill = 'linear-gradient(90deg, rgba(24, 112, 198, 0.96), rgba(92, 208, 255, 0.88))';
                accent = '#def6ff';
                caption = 'Cold';
            }
        } else if (ratio > 0.5) {
            if (ratio > 0.8) {
                fill = 'linear-gradient(90deg, rgba(190, 46, 18, 0.98), rgba(255, 116, 66, 0.9))';
                accent = '#ffe0d0';
                caption = 'Heat stroke risk';
            } else if (ratio > 0.65) {
                fill = 'linear-gradient(90deg, rgba(210, 122, 18, 0.96), rgba(255, 194, 74, 0.9))';
                accent = '#fff0c9';
                caption = 'Hot';
            } else {
                fill = 'linear-gradient(90deg, rgba(107, 182, 33, 0.96), rgba(217, 233, 82, 0.88))';
                accent = '#f3ffd4';
                caption = 'Warm';
            }
        }

        return { fill, accent, caption };
    }

    updateDebugModeDisplay(mode, modeName) {
        const display = document.getElementById('debug-mode-display');
        if (display) {
            display.textContent = `${mode} (${modeName})`;
        }
    }

    showCrashScreen() {
        if (this.crashScreen) {
            this.crashScreen.style.display = 'block';
        }
    }

    hideCrashScreen() {
        if (this.crashScreen) {
            this.crashScreen.style.display = 'none';
        }
    }

    _createPostProcessPanel() {
        const panel = document.createElement('div');
        panel.style.cssText = `
            pointer-events: auto;
            color: white;
            font-family: Georgia, "Times New Roman", serif;
            font-size: 12px;
            background:
                linear-gradient(180deg, rgba(80, 100, 60, 0.22), rgba(8, 18, 10, 0.84)),
                rgba(4, 10, 8, 0.82);
            padding: 12px;
            border-radius: 18px;
            border: 1px solid rgba(170, 220, 180, 0.28);
            box-shadow:
                inset 0 1px 0 rgba(255,255,255,0.15),
                0 16px 40px rgba(0,0,0,0.28);
            margin-top: 8px;
        `;

        const header = document.createElement('div');
        header.style.cssText = 'cursor:pointer; letter-spacing:0.08em; margin-bottom:6px; user-select:none;';
        header.innerHTML = '<strong>POST-PROCESSING</strong> <span style="opacity:0.5">[click to toggle]</span>';
        panel.appendChild(header);

        const body = document.createElement('div');
        body.style.display = 'block';
        panel.appendChild(body);

        header.addEventListener('click', () => {
            body.style.display = body.style.display === 'none' ? 'block' : 'none';
        });

        const formatSliderValue = (value, step) => {
            if (!Number.isFinite(value)) return String(value);
            const stepText = String(step ?? '');
            let decimals = 2;
            if (stepText.includes('e-')) {
                decimals = Math.max(2, Number(stepText.split('e-')[1]) || 2);
            } else if (stepText.includes('.')) {
                decimals = Math.max(2, stepText.split('.')[1].length);
            }
            return value.toFixed(Math.min(decimals, 4));
        };

        const mkSlider = (label, min, max, step, initial, onChange) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex; align-items:center; gap:6px; margin:4px 0;';
            const lbl = document.createElement('span');
            lbl.style.cssText = 'width:100px; flex-shrink:0; font-size:11px;';
            lbl.textContent = label;
            const slider = document.createElement('input');
            slider.type = 'range';
            slider.min = min; slider.max = max; slider.step = step;
            slider.value = initial;
            slider.style.cssText = 'flex:1; accent-color:#8cb870;';
            const val = document.createElement('span');
            val.style.cssText = 'width:44px; text-align:right; font-size:11px; font-family:monospace;';
            val.textContent = formatSliderValue(Number(initial), step);
            slider.addEventListener('input', () => {
                const v = parseFloat(slider.value);
                val.textContent = formatSliderValue(v, step);
                onChange(v);
            });
            row.appendChild(lbl);
            row.appendChild(slider);
            row.appendChild(val);
            body.appendChild(row);
            return slider;
        };

        const mkToggle = (label, initial, onChange) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex; align-items:center; gap:6px; margin:4px 0;';
            const cb = document.createElement('input');
            cb.type = 'checkbox'; cb.checked = initial;
            cb.style.cssText = 'accent-color:#8cb870;';
            const lbl = document.createElement('span');
            lbl.style.cssText = 'font-size:11px;';
            lbl.textContent = label;
            cb.addEventListener('change', () => onChange(cb.checked));
            row.appendChild(cb);
            row.appendChild(lbl);
            body.appendChild(row);
            return cb;
        };

        const exportRow = document.createElement('div');
        exportRow.style.cssText = 'display:flex; justify-content:flex-end; margin:4px 0 8px;';
        const exportBtn = document.createElement('button');
        exportBtn.textContent = 'Export HDR JSON';
        exportBtn.style.cssText = `
            border: 1px solid rgba(170, 220, 180, 0.35);
            border-radius: 999px;
            padding: 6px 10px;
            color: #eaf8df;
            font-family: inherit;
            font-size: 11px;
            letter-spacing: 0.08em;
            background:
                linear-gradient(180deg, rgba(116, 164, 94, 0.32), rgba(18, 38, 18, 0.72)),
                rgba(8, 16, 10, 0.78);
            box-shadow: inset 0 1px 0 rgba(255,255,255,0.18);
            cursor: pointer;
        `;
        exportBtn.addEventListener('click', () => {
            const data = this._buildPostprocessingExportData();
            if (!data) return;
            this._downloadJSON('postprocessing.json', data);
        });
        exportRow.appendChild(exportBtn);
        body.appendChild(exportRow);

        const tryBind = () => {
            const pp = this.engine?.renderer?.postProcessing;
            if (!pp) { setTimeout(tryBind, 500); return; }

            // Tone mapping
            const sep = document.createElement('div');
            sep.style.cssText = 'margin:8px 0 4px; opacity:0.5; font-size:10px; letter-spacing:0.1em;';
            sep.textContent = 'TONE MAPPING';
            body.appendChild(sep);

            mkToggle('Enable Post FX', pp.enabled !== false, v => { pp.enabled = v; });
            mkSlider('Exposure', 0.25, 2.0, 0.05, pp.exposure, v => { pp.exposure = v; });

            // Bloom
            const bloom = pp.bloomPass;
            if (bloom) {
                const bloomSep = document.createElement('div');
                bloomSep.style.cssText = 'margin:8px 0 4px; opacity:0.5; font-size:10px; letter-spacing:0.1em;';
                bloomSep.textContent = 'BLOOM';
                body.appendChild(bloomSep);

                mkToggle('Enable Bloom', bloom.enabled !== false, v => { bloom.enabled = v; });
                mkSlider('Threshold', 0.25, 2.5, 0.05, bloom.threshold, v => { bloom.threshold = v; });
                mkSlider('Knee', 0.0, 0.5, 0.01, bloom.knee, v => { bloom.knee = v; });
                mkSlider('Intensity', 0.0, 0.8, 0.01, bloom.intensity, v => { bloom.intensity = v; });
                mkSlider('Blend Factor', 0.35, 0.85, 0.01, bloom.blendFactor, v => { bloom.blendFactor = v; });
            }

            // Distortion
            const dist = pp.distortionPass;
            if (dist) {
                const sep = document.createElement('div');
                sep.style.cssText = 'margin:8px 0 4px; opacity:0.5; font-size:10px; letter-spacing:0.1em;';
                sep.textContent = 'DISTORTION';
                body.appendChild(sep);

                mkToggle('Enable Distortion', dist.enabled, v => { dist.enabled = v; });
                mkSlider('Strength', 0.0, 5.0, 0.1, dist.strength, v => { dist.strength = v; });
            }

            // Heat haze
            const haze = this.engine?.renderer?.heatHazeEmitter;
            if (haze) {
                const sep = document.createElement('div');
                sep.style.cssText = 'margin:8px 0 4px; opacity:0.5; font-size:10px; letter-spacing:0.1em;';
                sep.textContent = 'HEAT HAZE';
                body.appendChild(sep);

                mkSlider('Amplitude', 0.0, 0.02, 0.001, haze.amplitude, v => { haze.amplitude = v; });
                mkSlider('Frequency', 1.0, 30.0, 1.0, haze.frequency, v => { haze.frequency = v; });
                mkSlider('Speed', 0.5, 10.0, 0.5, haze.speed, v => { haze.speed = v; });
            }

            // Particle emissive
            const sep2 = document.createElement('div');
            sep2.style.cssText = 'margin:8px 0 4px; opacity:0.5; font-size:10px; letter-spacing:0.1em;';
            sep2.textContent = 'CAMPFIRE EMISSIVE';
            body.appendChild(sep2);

            const note = document.createElement('div');
            note.style.cssText = 'font-size:10px; opacity:0.6; margin-bottom:4px;';
            note.textContent = 'Requires particle system re-init to take effect.';
            body.appendChild(note);
        };

        tryBind();

        this.debugControls?.appendChild(panel);
        this._postProcessPanel = panel;
    }

    destroy() {
        this._midNearPanel?.dispose();
        this._midNearPanel = null;
        if (this.uiElement) {
            this.uiElement.remove();
            this.uiElement = null;
        }
        this._uiStyle?.remove();
        this._uiStyle = null;
        this._syncDetailSettings = null;
        this._hudContent = null;
        this._adaptiveQualityStatus = null;
        this._weatherPreviewStatus = null;
        this._debugToggleButton = null;
        if (this.crashScreen) {
            this.crashScreen.remove();
            this.crashScreen = null;
        }
        this.debugControls = null;
        this.engine = null;
        if (this._surfaceRegenTimer) {
            clearTimeout(this._surfaceRegenTimer);
            this._surfaceRegenTimer = null;
        }
    }
}
