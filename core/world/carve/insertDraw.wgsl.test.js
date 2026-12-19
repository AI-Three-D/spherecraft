import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { buildInsertVertexWGSL, buildInsertFragmentWGSL } from './insertDraw.wgsl.js';

describe('insert draw shader', () => {
    it('compiles on production terrain vertex module, with the rim through terrainVertexPlace', () => {
        const src = buildInsertVertexWGSL({ segments: 128, maxDepth: 11 });
        expect(src).toContain('fn vsInsert');
        expect(src).toContain('terrainVertexPlace(g.y * 129u + g.x, tile.instance)');
        for (const code of [src, buildInsertFragmentWGSL()]) {
            let error = null;
            try { validate(parseWgsl(code)); } catch (e) { error = String(e).slice(0, 800); }
            expect(error).toBeNull();
        }
    });
});
