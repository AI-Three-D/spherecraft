import { describe, expect, it } from 'vitest';
import { buildConifer, buildGround, instances, terrainHeight } from './geometry.js';

describe('forest geometry lab', () => {
    it('builds finite triangle geometry with usable normals and foliage', () => {
        for (const vertices of [buildGround(), buildConifer(731), buildConifer(990,true)]) {
            expect(vertices.length % 30).toBe(0);
            expect(vertices.length).toBeGreaterThan(0);
            for (let i=0;i<vertices.length;i+=10) {
                expect(Number.isFinite(vertices[i]) && Number.isFinite(vertices[i+1]) && Number.isFinite(vertices[i+2])).toBe(true);
                const normal=Math.hypot(vertices[i+3],vertices[i+4],vertices[i+5]);
                expect(normal).toBeGreaterThan(.99);
                expect(normal).toBeLessThan(1.01);
            }
        }
    });
    it('keeps seeded instances stable and rooted on the same terrain', () => {
        const a=instances(200,10,40,.7,.8,1.2);
        expect(a).toEqual(instances(200,10,40,.7,.8,1.2));
        expect(a).not.toEqual(instances(201,10,40,.7,.8,1.2));
        for (let i=0;i<a.length;i+=8) {
            expect(a[i+1]).toBeCloseTo(terrainHeight(a[i],a[i+2]),5);
            expect(a[i+3]).toBeGreaterThanOrEqual(.8);
            expect(a[i+3]).toBeLessThanOrEqual(1.2);
        }
    });
});
