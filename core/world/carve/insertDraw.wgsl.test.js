import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { buildInsertVertexWGSL, buildInsertFragmentWGSL } from './insertDraw.wgsl.js';
import { buildTerrainPassFragmentWGSL } from '../../renderer/terrain/shaders/webgpu/terrainPass.wgsl.js';
import { normalizeBiomeLandscape } from '../terrain-generator/biomeLandscapeConfig.js';

describe('insert draw shader', () => {
    it('compiles on production terrain vertex module, with the rim through terrainVertexPlace', () => {
        const src = buildInsertVertexWGSL({ segments: 128, maxDepth: 11 });
        expect(src).toContain('fn vsInsert');
        expect(src).toContain('terrainVertexPlace(g.y * 129u + g.x, tile.instance)');
        const terrainFragment = buildTerrainPassFragmentWGSL({ faceSizeMeters: 262144, fine: true, live: true, far: false });
        expect(buildInsertFragmentWGSL({ terrainFragment })).toContain('fn terrainShade(in: In) -> vec4<f32>');
        // With the landscape's biomes the insert's rock is the land's (its province's lithology, from the tile's climate).
        const biomeFragment = buildTerrainPassFragmentWGSL({ faceSizeMeters: 262144, fine: true, live: true, far: false, biome: normalizeBiomeLandscape({ preset: 'earth' }) });
        expect(buildInsertFragmentWGSL({ terrainFragment: biomeFragment })).toContain('biomeLithology(h(climate.a))');
        for (const code of [src, buildInsertFragmentWGSL({ terrainFragment }), buildInsertFragmentWGSL({ terrainFragment: biomeFragment })]) {
            let error = null;
            try { validate(parseWgsl(code)); } catch (e) { error = String(e.formatted ?? e).slice(0, 1500); }
            expect(error).toBeNull();
        }
    });
});
