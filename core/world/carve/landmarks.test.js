import { describe, expect, it } from 'vitest';
import { densifyPath, surveyDirs, readSurvey, chooseReach, gorgeSpec, SURVEY_STEP_M, GORGE_MAX_M } from './landmarks.js';
import { PatchTree } from './patchTree.js';
import { CarvedFeature } from './carvedFeature.js';
import { featureById } from './features/index.js';
import { cubePoint } from './patchFrame.js';

const R = 131072, FINE_GRID = 128 * 2 ** 11;
const norm = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
const S = Math.SQRT1_2;

// A V valley on face 4 (+z) near its centre (off the centre lines: no patch holds a hole across them), running along
// x = y, falling 3 % that way; its channel 40 m off the line x = y and wandering.
const X0 = 0.06 * R;
const local = d => { const x = d[0] / d[2] * R - X0, y = d[1] / d[2] * R - X0; return { along: (x + y) * S, across: (y - x) * S }; };
const channel = along => 40 + 20 * Math.sin(along / 300);
const height = d => { const { along, across } = local(d); return 500 - 0.03 * along + 0.6 * Math.abs(across - channel(along)); };
const at = (along, across = 0) => norm([(X0 + along * S - across * S) / R, (X0 + along * S + across * S) / R, 1]);

describe('gorge landmarks', () => {
    // The record: the L1 line, every 200 m, upstream first.
    const record = Array.from({ length: 16 }, (_, i) => at(-1500 + 200 * i));
    const stations = densifyPath(record, R);
    const dirs = surveyDirs(stations, R);
    const heights = Float32Array.from({ length: dirs.length / 4 }, (_, k) => height([dirs[4 * k], dirs[4 * k + 1], dirs[4 * k + 2]]));
    const survey = readSurvey(heights, stations.length);

    it('finds the channel off the record line, and a floor that only falls', () => {
        expect(stations.length).toBeGreaterThan(290);
        let worst = 0;
        stations.forEach((st, i) => {
            // the survey's across points one way: compare with the channel in the valley's own terms
            const side = local(norm(st.dir.map((x, k) => x + st.across[k] * 10 / R))).across - local(st.dir).across;
            worst = Math.max(worst, Math.abs(survey.offset[i] * Math.sign(side) - (channel(local(st.dir).along) - local(st.dir).across)));
        });
        expect(worst).toBeLessThan(12);
        for (let i = 1; i < survey.floor.length; i++) expect(survey.floor[i]).toBeLessThanOrEqual(survey.floor[i - 1]);
        expect(Math.min(...survey.relief.slice(20, -20))).toBeGreaterThan(40);
    });

    it('places a reach of at most the longest carved gorge, open downstream by the valley fall', () => {
        const [first, last] = chooseReach(survey.relief);
        expect((last - first) * SURVEY_STEP_M).toBe(GORGE_MAX_M);
        const line = [], floor = [];
        for (let i = first; i <= last; i++) {
            line.push(norm(stations[i].dir.map((x, k) => x + stations[i].across[k] * survey.offset[i] / R)));
            floor.push(survey.floor[i]);
        }
        const spec = gorgeSpec({ dirs: line, floor, world: { radius: R, fineGrid: FINE_GRID } });
        expect(spec).not.toBeNull();
        expect(spec.face).toBe(4);
        expect(Math.abs(spec.params.heading - Math.PI / 4)).toBeLessThan(0.05);
        // 3 % over the end ramp (about 1 km), at most 1/1.5 of that deep
        expect(spec.params.depth).toBeGreaterThan(15);
        expect(spec.params.depth).toBeLessThan(25);
        expect(Math.max(...spec.params.path.map(Math.abs))).toBeLessThan(60);

        // The feature on its patch, measured from the same ground: a floor only falling, the valley's sides above it.
        const tree = new PatchTree({ face: spec.face, rootDepth: spec.rootDepth, rootX: spec.rootX, rootY: spec.rootY, maxDepth: 11, faceSizeM: 2 * R });
        const f = new CarvedFeature({ generator: featureById('gorge'), params: spec.params, centre: spec.centre, latticeMeters: 8, tree, world: { radius: R, heightScale: 1 } });
        expect(Math.abs(f.centre.x - spec.centre.x)).toBeLessThan(1e-6);
        f.prepare((x, y) => height(norm(cubePoint(4, x / FINE_GRID, y / FINE_GRID))));
        expect(f.cut).not.toBeNull();
        const base = f.values.floorBase;
        for (let i = 1; i < base.length; i++) expect(base[i]).toBeLessThanOrEqual(base[i - 1]);
        expect(f.values.sideRise).toBeGreaterThan(10);
        expect(f.extent.below).toBeGreaterThan(spec.params.depth + f.values.sideRise);
    });

    it('makes no gorge where the valley hardly falls', () => {
        const flat = Array.from({ length: 121 }, (_, i) => at(-600 + 10 * i));
        expect(gorgeSpec({ dirs: flat, floor: flat.map(() => 100), world: { radius: R, fineGrid: FINE_GRID } })).toBeNull();
    });
});
