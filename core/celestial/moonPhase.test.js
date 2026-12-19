import { expect, it } from 'vitest';
import { StarSystem } from './StarSystem.js';

it('maps orbital opposition to full moon and quadrature to quarter moon', () => {
    const system = new StarSystem({ moonPhaseMode: 'orbital' });
    system.primaryStar = { position: { x: 1, y: 0, z: 0 } };
    const planet = { position: { x: 0, y: 0, z: 0 } };
    const moon = { orbitalParent: planet, position: { x: -1, y: 0, z: 0 } };
    expect(system._calculateOrbitalMoonPhase(moon).illumination).toBeCloseTo(1);
    moon.position = { x: 0, y: 0, z: 1 };
    expect(system._calculateOrbitalMoonPhase(moon).illumination).toBeCloseTo(0.5);
    moon.position = { x: 1, y: 0, z: 0 };
    expect(system._calculateOrbitalMoonPhase(moon).illumination).toBeCloseTo(0);
});

 it('accounts for the lower geometric horizon at altitude', () => {
    const system = new StarSystem();
    system.currentBody = { radius: 100 };
    expect(system._moonHorizonElevation({ x: 0, y: 100, z: 0 })).toBe(0);
    expect(system._moonHorizonElevation({ x: 0, y: 110, z: 0 })).toBeCloseTo(-Math.acos(100 / 110));
});
