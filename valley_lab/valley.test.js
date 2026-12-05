import { expect, test } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { cropInput, prepareInput, INPUT_FLOATS, SOURCE_FLOATS } from './guide.js';
import { filterPlan } from './filters.js';
import { PRESETS } from './presets.js';
import { valleyFiltersWGSL } from './filters.wgsl.js';
import { projectWGSL } from './projection.js';

test('the GPU filters and independent reach projection validate', () => {
    for (const shader of [valleyFiltersWGSL, projectWGSL]) {
        expect(() => validate(parseWgsl(shader))).not.toThrow();
    }
});

test('the grid solver subdivides the requested duration instead of clamping diffusion', () => {
    const knobs = { ...PRESETS.mapped, creep: 2 };
    const plan = filterPlan({ method: 'split', spacing: 4, years: 112000, steps: 1, knobs });
    const steps = plan.events.filter(event => event.kind === 'erode');
    expect(steps.length).toBeGreaterThan(1);
    expect(steps.reduce((total, event) => total + event.years, 0)).toBeCloseTo(112000);
    for (const step of steps) expect(step.years * 0.0012 * knobs.creep / 16).toBeLessThanOrEqual(0.24);
    expect(plan.halo).toBe(steps.length * 2);
});

test('an authored wet cell keeps its ground and level while dry neighbours blend from it', () => {
    const size = 33, spacing = 8, wet = 16 * size + 16;
    const samples = new Float32Array(size ** 2 * SOURCE_FLOATS);
    for (let i = 0; i < size ** 2; i++) samples.set([100, 84, -1e9, 9, -1, 0.5], i * SOURCE_FLOATS);
    samples.set([20, 65, 71, 0.6, 2], wet * SOURCE_FLOATS);
    const flow = { offsetM: 128, paths: [], n: 2, dx: 256, area: new Float32Array(4) };
    const { values } = prepareInput({ samples, size, spacing, seaLevel: -50 }, flow);
    expect(Array.from(values.subarray(wet * INPUT_FLOATS, wet * INPUT_FLOATS + 4))).toEqual([65, 65, 71, 0]);
    expect(values[(wet + 1) * INPUT_FLOATS]).toBeCloseTo(84, 1);
    expect(values[(wet + 16) * INPUT_FLOATS]).toBe(100);
});

test('cropping independent tiles carries their world origin through nested crops', () => {
    const input = { size: 17, spacing: 8, originM: 42, values: new Float32Array(17 * 17 * INPUT_FLOATS) };
    const a = cropInput(cropInput(input, 3, 4, 10), 2, 1, 4);
    const b = cropInput(input, 5, 5, 4);
    expect(a.x).toBe(b.x);
    expect(a.y).toBe(b.y);
    expect(a.originM).toBe(42);
    expect(a.values).toEqual(b.values);
});
