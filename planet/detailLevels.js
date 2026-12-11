// Resource sizes are selected before GPU initialization. Changing tier reloads
// the world so the old pools can be released before new ones are allocated.
export const DETAIL_LEVELS = Object.freeze({
    low: Object.freeze({ tilePoolMiB: 48, groundSize: 256, macroAtlasSize: 256, pixelRatio: 0.85, maxRenderSize: [1280, 720], lodErrorThreshold: 2048, predictiveStreaming: false, grass: false, volumetricClouds: false, cirrus: false, whitewater: false }),
    medium: Object.freeze({ tilePoolMiB: 384, groundSize: 512, macroAtlasSize: 512, pixelRatio: 1, maxRenderSize: [1920, 1080], grass: true, volumetricClouds: true, whitewater: true }),
    high: Object.freeze({ tilePoolMiB: 2048, groundSize: 1024, macroAtlasSize: 1024, pixelRatio: 1.5, maxRenderSize: null, grass: true, volumetricClouds: true, whitewater: true }),
});
export const DETAIL_STORAGE_KEY = 'spherecraft.detailLevel';
export function validDetailLevel(value) { return Object.hasOwn(DETAIL_LEVELS, value) ? value : 'high'; }
export function applyDetailLevel(config, value) {
    const level = validDetailLevel(value), tier = DETAIL_LEVELS[level];
    config.detailLevel = level;
    config.gpuQuadtree.tilePoolMaxBytes = tier.tilePoolMiB * 1024 * 1024;
    config.rendering.terrainShader.groundMaterialSize = tier.groundSize;
    config.rendering.grass.enabled = tier.grass;
    config.features.volumetricClouds = tier.volumetricClouds;
    if (tier.cirrus === false) {
        config.features.clouds = false;
        config.features.highClouds = false;
    }
    if (tier.lodErrorThreshold) config.gpuQuadtree.lodErrorThreshold = tier.lodErrorThreshold;
    if (tier.predictiveStreaming === false) config.gpuQuadtree.predictiveStreaming.enabled = false;
    config.rendering.pixelRatio = tier.pixelRatio;
    config.rendering.maxRenderSize = tier.maxRenderSize;
    Object.assign(config.rendering.adaptive, { stationaryPixelRatio: tier.pixelRatio, motionPixelRatio: tier.pixelRatio, fastMotionPixelRatio: tier.pixelRatio });
    return config;
}
