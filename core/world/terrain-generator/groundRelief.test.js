import { describe, expect, it } from 'vitest';
import { fbmMetricSphere3D } from '../shaders/webgpu/noiseLibraryJs.js';
import { GROUND_RELIEF, groundRelief, groundReliefWgsl, reliefParams, unpackHardness } from './groundRelief.js';
import { ORACLE_GULLY_SLOPES } from './oracleDetail.wgsl.js';

const randomDir = rand => {
    const u = rand() * 2 - 1, t = rand() * 2 * Math.PI, r = Math.sqrt(1 - u * u);
    return [r * Math.cos(t), r * Math.sin(t), u];
};
const lcg = seed => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);

describe('groundRelief', () => {
    it('divides its knolls by their measured spread', () => {
        const rand = lcg(7), R = GROUND_RELIEF;
        let s = 0, s2 = 0;
        const n = 40000;
        for (let k = 0; k < n; k++) {
            const v = fbmMetricSphere3D(randomDir(rand), R.waveM / 1000, 1000, 131072, R.octaves, R.seed, 2, R.gain);
            s += v; s2 += v * v;
        }
        expect(Math.sqrt(s2 / n - (s / n) ** 2)).toBeCloseTo(R.std, 2);
    });

    it('is where the gullies are not, and the same on any planet radius in metres', () => {
        const d = [0.3, 0.4, Math.sqrt(1 - 0.25)];
        expect(GROUND_RELIEF.slope).toEqual([...ORACLE_GULLY_SLOPES]);
        expect(groundRelief(d, 131072, ORACLE_GULLY_SLOPES[1], 0)).toBe(0);
        const flat = groundRelief(d, 131072, 0, 0);
        expect(Math.abs(flat)).toBeGreaterThan(0);
        // on a slope it is the share the gullies leave (their smoothstep), with no slope left without either
        const s = 0.5 * (ORACLE_GULLY_SLOPES[0] + ORACLE_GULLY_SLOPES[1]), t = (s - ORACLE_GULLY_SLOPES[0]) / (ORACLE_GULLY_SLOPES[1] - ORACLE_GULLY_SLOPES[0]);
        expect(groundRelief(d, 131072, s, 0) / flat).toBeCloseTo(1 - t * t * (3 - 2 * t), 6);
        // the same ground at a point 100 m away on two radii: metres, not angles
        const rand = lcg(3);
        let big = 0, small = 0;
        for (let k = 0; k < 2000; k++) {
            const a = randomDir(rand);
            big += groundRelief(a, 6.4e6, 0, 0) ** 2;
            small += groundRelief(a, 131072, 0, 0) ** 2;
        }
        expect(Math.sqrt(big / 2000)).toBeCloseTo(Math.sqrt(small / 2000), 0);
    });

    it('is higher on hard rock than on soft', () => {
        const rand = lcg(11);
        let hard = 0, soft = 0;
        for (let k = 0; k < 2000; k++) {
            const d = randomDir(rand);
            hard += groundRelief(d, 131072, 0, 3) ** 2;
            soft += groundRelief(d, 131072, 0, -1.5) ** 2;
        }
        expect(hard / soft).toBeCloseTo((GROUND_RELIEF.rock[1] / GROUND_RELIEF.rock[0]) ** 2, 1);
    });

    it('takes an export\'s parameters, and draws none for an export without them', () => {
        expect(reliefParams(null)).toBe(null);
        expect(() => reliefParams({ format: 'other' })).toThrow();
        expect(groundReliefWgsl({ relief: null })).toContain('return vec4<f32>(0.0)');
        const wgsl = groundReliefWgsl({ fields: 'hard5-strata3-pos8', relief: { ...GROUND_RELIEF, amplitudeM: 7 } });
        expect(wgsl).toContain('7.0 * gentle * rock');
        expect(wgsl).toContain('textureLoad(planetCutAtlas');
    });

    it('unpacks the hardness as the shader does', () => {
        expect(unpackHardness(0)).toEqual([0, 0]);
        expect(unpackHardness(31 << 11)[0]).toBeCloseTo(3, 6);
        expect(unpackHardness(1)[0]).toBeCloseTo(-1.5, 6);
    });
});
