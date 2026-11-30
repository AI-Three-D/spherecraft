import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { FOREST_PACK_WGSL, buildForestPlaceWGSL } from './forestPlace.wgsl.js';
import { buildForestDrawWGSL } from './forestDraw.wgsl.js';
import { buildArchetype } from './trees/treeGenerator.js';
import { SPECIES_KEYS } from './trees/species.js';
import { buildEcologyWriterWGSL } from '../../world/ecology/ecologyWriter.wgsl.js';
import { buildForestFieldWGSL } from '../../world/forest/forestField.wgsl.js';
import { ForestPass } from './ForestPass.js';
import { buildHiZWGSL } from './ForestHiZ.js';
import { FOREST_AIR_WGSL } from './ForestAtmosphere.js';
import { buildForestTrunksWGSL } from './ForestObstacles.js';
import { buildCanopyBuildWGSL, buildCanopyDrawWGSL, buildCanopyGroundWGSL } from './ForestCanopyLayer.js';

const valid = code => expect(() => validate(parseWgsl(code))).not.toThrow();

describe('forest', () => {
    it('validates placement, packing and draw shaders', () => {
        valid(buildForestPlaceWGSL({ field: { seed: 3 }, speciesAges: SPECIES_KEYS.map(() => [0.1, 0.1, 0.02]), variants: 2 }));
        valid(FOREST_PACK_WGSL);
        valid(buildForestDrawWGSL());
    });
    it('validates the ecology writer with the forest as its realized producer', () => {
        valid(buildEcologyWriterWGSL({ biome: null, realized: buildForestFieldWGSL({ seed: 9 }) }));
        valid(buildEcologyWriterWGSL({ biome: null }));
    });
    it('validates the trunk writer for the obstacle table', () => {
        valid(buildForestTrunksWGSL({ field: { seed: 2 }, speciesAges: SPECIES_KEYS.map(() => [0.1, 0.1, 0.02]), variants: 2 }));
    });
    it('validates the canopy mesh build and draw shaders', () => {
        valid(buildCanopyBuildWGSL({ field: { seed: 4 }, speciesAges: SPECIES_KEYS.map(() => [0.1, 0.1, 0.02]), variants: 2 }));
        valid(buildCanopyDrawWGSL(4));
        valid(buildCanopyGroundWGSL());
    });
    it('validates the forest air (directional haze, thinning, tint)', () => valid(FOREST_AIR_WGSL));
    it('declares a Hi-Z test other systems can bind', () => {
        valid(`${buildHiZWGSL({ frame: [0, 0], map: [0, 1] })}\n@compute @workgroup_size(1) fn main() { _ = hizOccluded(vec3<f32>(0.0, 0.0, -10.0), 1.0); }`);
    });
    it('builds repeatable archetypes with three LODs of falling cost', () => {
        for (const key of ['palm', 'birch']) {
            const a = buildArchetype(key, 0), b = buildArchetype(key, 0);
            expect(new Uint8Array(a.lods[0].vertices)).toEqual(new Uint8Array(b.lods[0].vertices));
            expect(a.triangles[0]).toBeGreaterThan(a.triangles[1]);
            expect(a.triangles[1]).toBeGreaterThan(a.triangles[2]);
            expect(a.crownFill).toBeGreaterThan(0.5);
            expect(a.crownFill).toBeLessThanOrEqual(a.crownRadius + 1e-6);
        }
    });
    it('maps registry stands to species shares, their ecosystem\'s stands, and leaves clearings empty', () => {
        const stands = [
            { numericId: 19, share: 3, trees: [{ species: 'forest:norway-spruce', share: 3 }, { species: 'forest:birch', share: 1 }], canopy: { cover: [0.6, 0.9], top: [16, 28] } },
            { numericId: 20, share: 1, trees: [], canopy: { cover: [0, 0], top: [0, 0] } },
        ];
        const pass = new ForestPass({ config: {}, planetConfig: { seed: 1 }, ecology: { compiled: { stands, ecosystems: [{ stands }] } } });
        const table = pass._standTable();
        const spruce = SPECIES_KEYS.indexOf('spruce'), birch = SPECIES_KEYS.indexOf('birch');
        expect(table[19 * 20] >>> 16).toBe(spruce);
        expect(table[19 * 20] & 0xFFFF).toBe(Math.round(0.75 * 65535));
        expect(table[19 * 20 + 1] >>> 16).toBe(birch);
        expect(table[20 * 20]).toBe(0xFFFFFFFF);
        expect(Array.from(new Float32Array(table.buffer, (19 * 20 + 8) * 4, 4))).toEqual([0.6, 0.9, 16, 28].map(Math.fround));
        // Both stands list the ecosystem: 19 up to 3/4 of the pick, then 20.
        expect([table[20 * 20 + 12] >>> 16, table[20 * 20 + 12] & 0xFFFF, table[20 * 20 + 13] >>> 16]).toEqual([19, Math.round(0.75 * 65535), 20]);
    });
});
