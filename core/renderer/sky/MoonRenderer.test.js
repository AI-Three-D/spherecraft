import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { Vector3 } from '../../../shared/math/index.js';
import { MoonRenderer } from './MoonRenderer.js';

describe('moon disc', () => {
    it('validates its WebGPU shaders', () => {
        const moon = new MoonRenderer({});
        expect(() => validate(parseWgsl(moon._getMoonVertexWGSL()))).not.toThrow();
        expect(() => validate(parseWgsl(moon._getMoonFragmentWGSL()))).not.toThrow();
    });
    it('scales the apparent disc without changing its phase or illumination', () => {
        const moon = new MoonRenderer({});
        moon.angularDiameterScale = 6;
        moon.update(null, { direction: new Vector3(1, 0, 0), angularDiameter: 0.009, elevation: 0.5, phase: 0.25, illumination: 0.5 }, null);
        expect(moon.angularDiameter).toBeCloseTo(0.054);
        expect(moon.phase).toBe(0.25);
        expect(moon.illumination).toBe(0.5);
    });
    it('stays opaque down to the horizon and hides below it', () => {
        const moon = new MoonRenderer({});
        const info = { direction: new Vector3(1, 0, 0), angularDiameter: 0.009, phase: 0.5, illumination: 1 };
        moon.update(null, { ...info, elevation: 0 }, null);
        expect(moon.visible).toBe(true);
        expect(moon.opacity).toBe(1);
        moon.update(null, { ...info, elevation: -0.1, horizonElevation: -0.2 }, null);
        expect(moon.visible).toBe(true);
        moon.update(null, { ...info, elevation: -0.02 }, null);
        expect(moon.visible).toBe(false);
    });
});

it('passes the configured size from the game configuration to the renderer', async () => {
    const { createEngineConfig } = await import('../../../planet/runtimeConfigs.js');
    const config = createEngineConfig();
    expect(config.rendering.moonDisc.angularDiameterScale).toBe(9);
    const moon = new MoonRenderer({});
    moon.angularDiameterScale = config.rendering.moonDisc.angularDiameterScale;
    moon.update(null, { direction: new Vector3(1, 0, 0), angularDiameter: 0.009, elevation: 0.5, phase: 0.5, illumination: 1 }, null);
    expect(moon.angularDiameter).toBeCloseTo(0.081);
});
