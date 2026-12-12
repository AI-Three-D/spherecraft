import { describe, expect, it } from 'vitest';
import { ECO_NEIGHBOUR_DIRS, ECO_NEIGHBOUR_WORDS, ecoTurn, neighbourSlot, neighbourTile, tileKeyHi, tileKeyLo } from './ecologyNeighbours.js';
import { faceDirection } from './ecologyLattice.js';
import { EcologyField } from './EcologyField.js';
import { ECO_MISSING, ECO_PENDING, ECO_READY } from './ecologyField.wgsl.js';

const SIZE = 32;

// The reader's mapping (ecologyField.wgsl.js ecologyTexelRef): a texel index past the tile's edge in direction s, into
// the neighbour's texels.
function across(t, s, turn) {
    const p = [t[0] + 0.5 - (s[0] + 0.5) * SIZE, t[1] + 0.5 - (s[1] + 0.5) * SIZE];
    const q = ecoTurn(p, turn);
    return [Math.floor(q[0] + SIZE / 2), Math.floor(q[1] + SIZE / 2)];
}
function texelDir(face, depth, x, y, t) {
    const n = 2 ** depth;
    const d = faceDirection(face, (x + (t[0] + 0.5) / SIZE) / n, (y + (t[1] + 0.5) / SIZE) / n);
    const l = Math.hypot(...d);
    return d.map(v => v / l);
}
const angle = (a, b) => Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));

describe('ecology neighbours', () => {
    it('numbers the eight directions 0..7', () => {
        expect(ECO_NEIGHBOUR_DIRS.map(([sx, sy]) => neighbourSlot(sx, sy))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it('finds the tiles beside on the same face unturned', () => {
        expect(neighbourTile(4, 3, 2, 5, 1, 0)).toEqual({ face: 4, x: 3, y: 5, turn: 0 });
        expect(neighbourTile(4, 3, 2, 5, -1, -1)).toEqual({ face: 4, x: 1, y: 4, turn: 0 });
    });

    it('has no tile past a face corner (three faces meet at the cube corner)', () => {
        expect(neighbourTile(0, 2, 3, 3, 1, 1)).toBeNull();
        expect(neighbourTile(0, 2, 0, 0, -1, -1)).toBeNull();
    });

    it('maps the texels past every face edge onto the next face, next to the edge texels, and back', () => {
        const depth = 2, n = 4;
        let checked = 0;
        for (let face = 0; face < 6; face++) {
            for (let x = 0; x < n; x++) {
                for (let y = 0; y < n; y++) {
                    for (const [sx, sy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                        const nb = neighbourTile(face, depth, x, y, sx, sy);
                        expect(nb).not.toBeNull();
                        if (nb.face === face) continue;
                        for (const k of [0, 7, 31]) {
                            // The edge texel inside, and the one past the edge read from the neighbour.
                            const inside = sx ? [sx > 0 ? SIZE - 1 : 0, k] : [k, sy > 0 ? SIZE - 1 : 0];
                            const past = [inside[0] + sx, inside[1] + sy];
                            const q = across(past, [sx, sy], nb.turn);
                            expect(q.every(v => v >= 0 && v < SIZE)).toBe(true);
                            // A texel apart in the world, as the edge texel is from the one inside it.
                            const gap = angle(texelDir(face, depth, x, y, inside), texelDir(nb.face, depth, nb.x, nb.y, q));
                            const step = angle(texelDir(face, depth, x, y, inside), texelDir(face, depth, x, y, [inside[0] - sx, inside[1] - sy]));
                            expect(gap / step).toBeGreaterThan(0.8);
                            expect(gap / step).toBeLessThan(1.25);
                            // And from the neighbour, the texel past its edge back towards this tile is the edge texel.
                            const back = ecoTurn([-sx, -sy], nb.turn).map(Math.round);
                            const home = neighbourTile(nb.face, depth, nb.x, nb.y, back[0], back[1]);
                            expect(home).toMatchObject({ face, x, y });
                            expect(across([q[0] + back[0], q[1] + back[1]], back, home.turn)).toEqual(inside);
                            checked++;
                        }
                    }
                }
            }
        }
        expect(checked).toBe(6 * 4 * 4 * 3);
    });

    it('maps the corners past a face edge (not a cube corner) onto the next face', () => {
        const nb = neighbourTile(0, 2, 3, 1, 1, 1);
        const edge = neighbourTile(0, 2, 3, 1, 1, 0);
        expect(nb).not.toBeNull();
        expect(nb.face).toBe(edge.face);
        expect(nb.turn).toBe(edge.turn);
    });
});

// The readers trust the table (ecologyTexelRef reads no record): it must name a neighbour's layer exactly while that
// layer holds the neighbour and its field is made, as EcologyField.update keeps it.
describe('EcologyField neighbours table', () => {
    it('names a neighbour only while its field is made, and forgets it when its layer goes', () => {
        const f = new EcologyField({});
        f._initLayers(4);
        const tile = (face, depth, x, y) => ({ face, depth, x, y, keyLo: tileKeyLo(x, y), keyHi: tileKeyHi(face, depth) });
        const entry = (layer, sx, sy) => f._neighbours[layer * ECO_NEIGHBOUR_WORDS + 2 * neighbourSlot(sx, sy)];
        const set = (layer, t, state) => f._setRecord(layer, t.keyLo, t.keyHi, state, 0);
        const a = tile(0, 3, 2, 2), b = tile(0, 3, 3, 2);
        f._claim(0, a); set(0, a, ECO_PENDING);
        f._claim(1, b); set(1, b, ECO_PENDING);
        f._updateNeighbours();
        expect(entry(0, 1, 0)).toBe(0);
        // b made: a names it, across its +x edge; a not yet made: b does not name it.
        set(1, b, ECO_READY); f._updateNeighbours();
        expect(entry(0, 1, 0) >>> 31).toBe(1);
        expect(entry(0, 1, 0) & 0xFFF).toBe(1);
        expect(f._neighbours[2 * neighbourSlot(1, 0) + 1]).toBe(b.keyLo);
        expect(entry(1, -1, 0)).toBe(0);
        set(0, a, ECO_READY); f._updateNeighbours();
        expect(entry(1, -1, 0) >>> 31).toBe(1);
        expect(entry(1, -1, 0) & 0xFFF).toBe(0);
        // b's layer lost (as update: released, then missing), and taken by a far tile, made at once: a names nothing there.
        f._release(1); f._setRecord(1, 0, 0, ECO_MISSING, 0); f._updateNeighbours();
        expect(entry(0, 1, 0)).toBe(0);
        const c = tile(2, 3, 0, 0);
        f._claim(1, c); set(1, c, ECO_PENDING); set(1, c, ECO_READY); f._updateNeighbours();
        expect(entry(0, 1, 0)).toBe(0);
        // b back, in another layer: named again once made.
        f._claim(2, b); set(2, b, ECO_PENDING); f._updateNeighbours();
        expect(entry(0, 1, 0)).toBe(0);
        set(2, b, ECO_READY); f._updateNeighbours();
        expect(entry(0, 1, 0) & 0xFFF).toBe(2);
    });
});
