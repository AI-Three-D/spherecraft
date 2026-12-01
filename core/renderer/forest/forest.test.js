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
    it('keeps the shadow cascades\' texels on the ground as the camera walks and the sun turns', () => {
        const pass = new ForestPass({ config: {}, device: { queue: { writeBuffer() {} } } });
        Object.assign(pass, { _shadowSize: 2048, _shadowFarSize: 2048, _shadowBuffer: {}, _shadowRects: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]] });
        const unit = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
        const R = 130000, up0 = unit([-0.94, 0.15, -0.29]);
        // Across the sun: the old frame (from the camera's up) never snapped this way.
        let sun = unit([0.2, 0.9, 0.4]);
        const across = unit([up0[1] * sun[2] - up0[2] * sun[1], up0[2] * sun[0] - up0[0] * sun[2], up0[0] * sun[1] - up0[1] * sun[0]]);
        const cam0 = up0.map(v => v * (R + 2));
        const P = cam0.map((v, i) => v + across[i] * 7 + up0[i] * 0.5);
        // P's place in a cascade's map, in texels (from the matrix the shaders get).
        const texelOf = (m, cam, size) => {
            const rel = P.map((v, i) => v - cam[i]);
            const clip = [0, 1].map(r => m[r] * rel[0] + m[4 + r] * rel[1] + m[8 + r] * rel[2] + m[12 + r]);
            // Map columns and rows (rows run down, against the light's up), as the shaders read them.
            return [(clip[0] * 0.5 + 0.5) * size, (0.5 - clip[1] * 0.5) * size];
        };
        const fractionOff = v => Math.abs(v - Math.round(v));
        // The foliage's hole cell at P (forestDraw.wgsl.js shadowHole): its map texel plus the cascade's grid offsets.
        const holeOf = (at, grid) => [0, 1].map(c => Math.floor((((Math.floor(at[c]) + grid[c]) % (grid[3] * 256)) + grid[3] * 256) % (grid[3] * 256) / grid[3]));
        let first = null, firstHole = null;
        for (let k = 0; k < 40; k++) {
            const cam = cam0.map((v, i) => v + across[i] * 0.013 * k);
            const near = pass._cascades(cam, unit(cam), sun).near;
            const at = texelOf(near.m, cam, 2048);
            first ??= at;
            firstHole ??= holeOf(at, near.grid);
            // The camera moved; P stays on the same spot of a texel (the map moved by whole texels), in the same hole cell.
            for (const c of [0, 1]) expect(fractionOff(at[c] - first[c])).toBeLessThan(2e-3);
            expect(holeOf(at, near.grid)).toEqual(firstHole);
        }
        // Back where it started: the same texel of the world and the same hole, wherever the map now lies.
        const back = pass._cascades(cam0, up0, sun).near, atBack = texelOf(back.m, cam0, 2048);
        for (const c of [0, 1]) expect(fractionOff(atBack[c] - first[c])).toBeLessThan(2e-3);
        expect(holeOf(atBack, back.grid)).toEqual(firstHole);
        // A turning sun swings the grid about a point near the camera, not about the planet's centre: P (7 m off)
        // moves a hair a frame, not a random part of a texel.
        const cam = cam0.map((v, i) => v + across[i] * 0.52);
        let last = texelOf(pass._cascades(cam, unit(cam), sun).near.m, cam, 2048);
        for (let k = 0; k < 20; k++) {
            sun = unit(sun.map((v, i) => v + across[i] * 1.75e-3));
            const at = texelOf(pass._cascades(cam, unit(cam), sun).near.m, cam, 2048);
            expect(Math.hypot(at[0] - last[0], at[1] - last[1])).toBeLessThan(0.5);
            last = at;
        }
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
