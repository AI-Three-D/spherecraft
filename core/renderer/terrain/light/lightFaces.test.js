import { describe, expect, it } from 'vitest';
import { faceUVToDir } from '../../../world/hydrology/waterGraph.js';
import { TERRAIN_LIGHT_HEIGHT_WGSL } from './terrainLight.wgsl.js';
import { faceDirection } from './TerrainLightMap.js';
import { faceDirection as cloudFaceDirection } from '../../volumetricClouds/CloudLandMap.js';
import { buildLandMapShader } from '../../volumetricClouds/shaders/cloudLandMap.wgsl.js';

// The terrain light map and the clouds' land map place each tile and read its heights with their own face mapping; it
// must be the one the tiles are drawn with (getCubePoint, as faceUVToDir), or the land they read is mirrored on the
// faces where the two differ.
const norm = (d) => { const l = Math.hypot(...d); return d.map((a) => a / l); };

// faceUv's switch, read from the shader source as JS.
function shaderFaceUv(code) {
    const body = code.slice(code.indexOf('fn faceUv('));
    const cases = [...body.slice(0, body.indexOf('return')).matchAll(/(case (\d)u|default): \{ s = ([^;]+); t = ([^;]+); \}/g)];
    expect(cases).toHaveLength(6);
    const fn = (e) => new Function('d', `return ${e.replace(/abs\(/g, 'Math.abs(').replace(/d\.([xyz])/g, (_, c) => `d[${'xyz'.indexOf(c)}]`)};`);
    const table = {};
    for (const c of cases) table[c[2] ?? 5] = [fn(c[3]), fn(c[4])];
    return (face, d) => [table[face][0](d) * 0.5 + 0.5, table[face][1](d) * 0.5 + 0.5];
}

const samples = [];
for (let face = 0; face < 6; face++) for (const [u, v] of [[0.1, 0.2], [0.8, 0.35], [0.5, 0.9], [0.27, 0.73]]) samples.push([face, u, v]);

describe.each([
    ['terrain light map', faceDirection, TERRAIN_LIGHT_HEIGHT_WGSL],
    ['cloud land map', cloudFaceDirection, buildLandMapShader({ wet: [], forest: [] })],
])('%s faces', (_, faceDirection, code) => {
    it('places tiles where getCubePoint draws them', () => {
        for (const [face, u, v] of samples) {
            const got = norm(faceDirection(face, u, v)), want = faceUVToDir(face, u, v);
            for (let i = 0; i < 3; i++) expect(got[i], `face ${face} (${u}, ${v})`).toBeCloseTo(want[i], 12);
        }
    });

    it('reads tile heights at the face UV getCubePoint gives', () => {
        const faceUv = shaderFaceUv(code);
        for (const [face, u, v] of samples) {
            const [gu, gv] = faceUv(face, faceUVToDir(face, u, v));
            expect(gu, `face ${face}`).toBeCloseTo(u, 12);
            expect(gv, `face ${face}`).toBeCloseTo(v, 12);
        }
    });
});
