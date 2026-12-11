import { describe, expect, it } from 'vitest';
import { createEngineConfig } from './runtimeConfigs.js';
import { applyDetailLevel, DETAIL_LEVELS, validDetailLevel } from './detailLevels.js';

describe('detail levels', () => {
    it('applies each resource budget before initialization', () => {
        for (const [level, tier] of Object.entries(DETAIL_LEVELS)) {
            const config = applyDetailLevel(createEngineConfig(), level);
            expect(config.detailLevel).toBe(level);
            expect(config.gpuQuadtree.tilePoolMaxBytes).toBe(tier.tilePoolMiB * 1024 * 1024);
            expect(config.rendering.terrainShader.groundMaterialSize).toBe(tier.groundSize);
            expect(config.rendering.adaptive.stationaryPixelRatio).toBe(tier.pixelRatio);
            expect(config.rendering.grass.enabled).toBe(tier.grass);
            expect(config.features.volumetricClouds).toBe(tier.volumetricClouds);
        }
    });
    it('falls back safely for unknown values', () => expect(validDetailLevel('unknown')).toBe('high'));
});
