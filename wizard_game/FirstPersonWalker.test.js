import { describe, expect, it } from 'vitest';
import { FirstPersonWalker } from './FirstPersonWalker.js';

const R = 131072;
function engine(groundM) {
    const camera = {
        position: { x: 0, y: R + 500, z: 0 }, target: { x: 0, y: R + 400, z: -100 }, up: { x: 0, y: 1, z: 0 },
        setPosition(x, y, z) { Object.assign(this.position, { x, y, z }); },
        lookAt(x, y, z) { Object.assign(this.target, { x, y, z }); },
    };
    return {
        camera, cameraMode: 'firstPerson', canvas: { addEventListener() {}, removeEventListener() {} },
        planetConfig: { radius: R, origin: { x: 0, y: 0, z: 0 } },
        waterService: { _sampler: { sampleDirsNatural: async () => new Float32Array([groundM]) } },
        inputManager: { isLeftDragging: () => false },
    };
}
const settle = () => new Promise(r => setTimeout(r, 0));

describe('FirstPersonWalker', () => {
    it('stands at eye height over the ground under the camera', async () => {
        globalThis.document ??= { pointerLockElement: null };
        const e = engine(1800), w = new FirstPersonWalker(e);
        w.enter();
        await settle();
        w.update(1 / 60, {}, { x: 0, y: 0 });
        expect(Math.hypot(e.camera.position.x, e.camera.position.y, e.camera.position.z)).toBeCloseTo(R + 1800 + 1.7, 3);
    });
    it('walks along the surface at walking speed, keeping its height over the ground', async () => {
        const e = engine(1800), w = new FirstPersonWalker(e);
        w.enter();
        await settle();
        w.update(0.016, {}, { x: 0, y: 0 });
        const p0 = { ...e.camera.position };
        for (let i = 0; i < 60; i++) { w.update(1 / 60, { w: true }, { x: 0, y: 0 }); await settle(); }
        const p1 = e.camera.position;
        const moved = Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z);
        expect(moved).toBeGreaterThan(1.4);
        expect(moved).toBeLessThan(1.8);
        expect(Math.hypot(p1.x, p1.y, p1.z)).toBeCloseTo(R + 1800 + 1.7, 3);
        // It walked where the camera looked (toward -z).
        expect(p1.z).toBeLessThan(p0.z);
    });
});
