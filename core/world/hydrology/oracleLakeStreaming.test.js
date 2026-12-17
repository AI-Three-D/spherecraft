import { describe, expect, it } from 'vitest';
import { WaterService } from './WaterService.js';

const R = 131000, N = 64;

// Small square lakes spaced along the equator, every 1 km.
function service(count, cap) {
    const all = [];
    for (let g = 0; g < count; g++) {
        const a = g * 1000 / R, c = [Math.cos(a), Math.sin(a), 0];
        const e1 = [-Math.sin(a), Math.cos(a), 0], e2 = [0, 0, 1];
        const frame = { c, e1, e2, x0: -40, y0: -40, spacing: 10, nx: 8, ny: 8 };
        all.push({ id: g, centre: c, levelM: 10 + g, radiusM: 40, frame, mask: new Uint8Array(64).fill(2), maskCells: [g] });
    }
    const svc = Object.create(WaterService.prototype);
    Object.assign(svc, { radius: R, config: { gridN: N }, version: 0, planetConfig: { origin: { x: 0, y: 0, z: 0 } }, state: 'ready' });
    svc._oracleLakes = { all, records: [], cap, outflow: new Set(), slotOf: new Map(), ofSlot: [], recs: new Map(), publishedAt: null, publishes: 0 };
    return svc;
}
const at = g => ({ x: Math.cos(g * 1000 / R) * (R + 100), y: Math.sin(g * 1000 / R) * (R + 100), z: 0 });

describe('oracle lake streaming', () => {
    it('publishes every lake once, in export order, when they fit', () => {
        const svc = service(10, 16);
        svc._publishOracleLakes(null);
        expect(svc.lakes.map(l => l.id)).toEqual([...Array(10).keys()]);
        expect(svc.lakes.map(l => l.level)).toEqual(svc._oracleLakes.all.map(b => b.levelM));
        const v = svc.version;
        svc.update(at(50));
        expect(svc.version).toBe(v);
    });

    it('keeps the lakes nearest the camera in contiguous slots, refilling freed slots as it moves', () => {
        const svc = service(100, 20);
        svc.update(at(10.5));
        const O = svc._oracleLakes, slots = () => [...svc.refined.keys()].sort((a, b) => a - b);
        expect(svc.lakes.length).toBe(20);
        expect(slots()).toEqual([...Array(20).keys()]);
        expect(new Set(O.ofSlot)).toEqual(new Set([...Array(20).keys()].map(k => k + 1)));
        const v = svc.version;
        // under 2 km: no relisting
        svc.update(at(11.5));
        expect(svc.version).toBe(v);
        svc.update(at(30.5));
        expect(svc.version).toBe(v + 1);
        expect(slots()).toEqual([...Array(20).keys()]);
        expect(O.slotOf.has(30) && !O.slotOf.has(1)).toBe(true);
        expect(svc.lakes.every(l => l.level === 10 + O.ofSlot[l.id] && svc.refined.get(l.id).level === l.level)).toBe(true);
        expect([...O.slotOf].every(([g, s]) => O.ofSlot[s] === g)).toBe(true);
    });

    it('a lake that stays keeps its record object, so the GPU applies it once', () => {
        const svc = service(100, 20);
        svc.update(at(10));
        const O = svc._oracleLakes, s = O.slotOf.get(10), rec = svc.refined.get(s);
        svc.update(at(14));
        expect(O.slotOf.get(10)).toBe(s);
        expect(svc.refined.get(s)).toBe(rec);
    });
});
