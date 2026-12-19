import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { buildInsertVertexWGSL, buildInsertFragmentWGSL } from './insertDraw.wgsl.js';
import { buildTerrainPassFragmentWGSL } from '../../renderer/terrain/shaders/webgpu/terrainPass.wgsl.js';

describe('insert draw shader', () => {
    it('compiles on production terrain vertex module, with the rim through terrainVertexPlace', () => {
        const src = buildInsertVertexWGSL({ segments: 128, maxDepth: 11 });
        expect(src).toContain('fn vsInsert');
        expect(src).toContain('terrainVertexPlace(g.y * 129u + g.x, tile.instance)');
        const terrainFragment = buildTerrainPassFragmentWGSL({ faceSizeMeters: 262144, fine: true, live: true, far: false });
        expect(buildInsertFragmentWGSL({ terrainFragment })).toContain('fn terrainShade(in: In) -> vec4<f32>');
        for (const code of [src, buildInsertFragmentWGSL({ terrainFragment })]) {
            let error = null;
            try { validate(parseWgsl(code)); } catch (e) { error = String(e).slice(0, 800); }
            expect(error).toBeNull();
        }
    });
});
