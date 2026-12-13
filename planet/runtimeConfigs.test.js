import { expect, it } from 'vitest';
import { Vector3 } from '../shared/math/index.js';
import { MoonRenderer } from '../core/renderer/sky/MoonRenderer.js';
import { createEngineConfig } from './runtimeConfigs.js';

it('passes the configured moon size from the game configuration to the renderer', () => {
    const config = createEngineConfig();
    expect(config.rendering.moonDisc.angularDiameterScale).toBe(9);
    const moon = new MoonRenderer({});
    moon.angularDiameterScale = config.rendering.moonDisc.angularDiameterScale;
    moon.update(null, { direction: new Vector3(1, 0, 0), angularDiameter: 0.009, elevation: 0.5, phase: 0.5, illumination: 1 }, null);
    expect(moon.angularDiameter).toBeCloseTo(0.081);
});
