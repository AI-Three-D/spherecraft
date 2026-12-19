// Where rocks stand: a function of the place, the seed and the land's shape.
//
// Positions are metres on the patch, x east and y north (see rocks.js for how
// they map to the face). `land(x, y)` is the ground's height there, or null
// where it isn't known yet.

import { noise3 } from '../../core/world/carve/features/noise.js';
import { random } from './rockShapes.js';

/** Side of a scatter cell, metres. */
export const CELL = 72;
/** Ground heights kept per rock: GROUND × GROUND over its footprint. */
export const GROUND = 8;

const hash = (x, y, seed) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(seed, 83492791)) | 0;

/** The land around a point: height, slope (rise over run), the direction it falls in, and how far the point stands out. */
export function landAt(land, x, y, reach) {
    const h = land(x, y), e = land(x + reach, y), w = land(x - reach, y), n = land(x, y + reach), s = land(x, y - reach);
    if ([h, e, w, n, s].includes(null)) return null;
    const gx = (e - w) / (2 * reach), gy = (n - s) / (2 * reach), slope = Math.hypot(gx, gy);
    return { h, slope, down: Math.atan2(-gy, -gx), out: (h - (e + w + n + s) / 4) / reach };
}

/**
 * Rocks of one cell.
 * @param {object} o
 * @param {(x: number, y: number) => number|null} o.land
 * @param {number} o.seed
 * @param {number} o.outcrops   0..1
 * @param {number} o.slabs      0..1
 * @param {number} o.rubble     0..1, loose blocks around outcrops
 * @param {number} o.size       scale of everything
 * @param {object[]} o.pieces   library (kind)
 * @returns {Array<{ piece: number, x: number, y: number, turn: number, scale: number }>|null}   null while the land isn't known
 */
export function scatterCell(cx, cy, { land, seed, outcrops, slabs, rubble, size, pieces }) {
    const rng = random(hash(cx, cy, seed)), x = (cx + rng(0.15, 0.85)) * CELL, y = (cy + rng(0.15, 0.85)) * CELL, here = landAt(land, x, y, 14);
    if (!here) return null;
    const out = [], used = new Set();
    // Not the same large rock twice beside each other, as long as there are others.
    const of = (kind) => {
        const kin = pieces.filter(p => p.kind === kind), fresh = kin.filter(p => !used.has(p.index)), all = kind === 'boulder' || !fresh.length ? kin : fresh, piece = all[Math.floor(rng() * all.length)].index;
        used.add(piece);
        return piece;
    };
    // Rocks come in fields, with bare land between them.
    const field = Math.min(Math.max(0.42 + 1.5 * noise3(x / 340, y / 340, seed + 0.5) + 0.4 * noise3(x / 130, y / 130, seed + 4.5), 0), 1.5);
    // The same strike over a wide area: beds run on from one outcrop to the next.
    const strike = 2.2 * Math.PI * noise3(x / 1500, y / 1500, seed + 9.5) + rng(-0.16, 0.16), lie = (a) => (rng() < 0.5 ? a : a + Math.PI);
    const steep = (a, b) => Math.min(Math.max((here.slope - a) / (b - a), 0), 1);
    const forOutcrop = outcrops * 1.5 * field * (0.25 + 0.75 * steep(0.16, 0.5)) * (1 + 3 * Math.max(here.out, 0)) * (1 - 0.8 * steep(1.1, 1.5));
    const forSlab = slabs * 1.4 * (1.1 - 0.5 * field) * (1 - steep(0.3, 0.55));
    if (rng() < forSlab) {
        const first = { piece: of('slab'), x, y, turn: rng(0, 2 * Math.PI), scale: size * rng(0.75, 1.45) };
        out.push(first);
        // Often a second one beside it, lower on the slope.
        if (rng() < 0.45) {
            const piece = of('slab'), scale = first.scale * rng(0.5, 0.85), d = 0.5 * (pieces[first.piece].size * first.scale + pieces[piece].size * scale), a = here.down + rng(-1.2, 1.2);
            out.push({ piece, x: x + Math.cos(a) * d, y: y + Math.sin(a) * d, turn: rng(0, 2 * Math.PI), scale });
        }
        for (let i = 0; i < 4 * rubble; i++) { const a = rng(0, 2 * Math.PI), d = rng(10, 22) * first.scale; out.push({ piece: of('boulder'), x: x + Math.cos(a) * d, y: y + Math.sin(a) * d, turn: rng(0, 6.28), scale: size * rng(0.35, 1) }); }
        return out;
    }
    if (rng() >= forOutcrop) return out;
    // Crests where the land stands out or is steep, piles of blocks on the gentler shoulders, tilted ledges everywhere.
    const r = rng(), kind = r < 0.2 + 0.4 * steep(0.4, 0.9) + Math.max(here.out, 0) ? 'crag' : r > 0.86 + 0.2 * steep(0.3, 0.6) ? 'tor' : 'ledges';
    // Most are small, a few much larger, and those stand where the field is densest.
    const scale = size * (0.5 + 1.0 * rng() ** 1.6 + 1.5 * rng() ** 5 * (0.4 + field));
    out.push({ piece: of(kind), x, y, turn: kind === 'tor' ? rng(0, 6.28) : lie(strike), scale });
    const companions = Math.floor(rng(0.6, 4.2) * field + 0.5);
    for (let i = 0; i < companions; i++) {
        const along = (i % 2 ? -1 : 1) * rng(7, 14) * scale * (1 + 0.45 * i), across = rng(-7, 7) * scale;
        out.push({ piece: of(rng() < 0.75 ? kind : 'ledges'), x: x + Math.cos(strike) * along - Math.sin(strike) * across, y: y + Math.sin(strike) * along + Math.cos(strike) * across, turn: lie(strike) + rng(-0.1, 0.1), scale: scale * rng(0.4, 0.95) });
    }
    // What has fallen lies below, larger blocks further down.
    for (let i = 0; i < 14 * rubble * Math.min(scale / size, 1.3); i++) {
        const far = rng() ** 1.3, a = here.down + rng(-1, 1) * (1.5 - steep(0.1, 0.6) * 0.8), d = (6 + 22 * far) * scale;
        out.push({ piece: of('boulder'), x: x + Math.cos(a) * d, y: y + Math.sin(a) * d, turn: rng(0, 6.28), scale: size * (0.22 + 0.5 * rng() ** 2 + 0.6 * far * rng() ** 2) });
    }
    return out;
}

/** Every piece of the library side by side, a row per kind, from (x, y). */
export function gallery(pieces, x, y, { size }) {
    const out = [], rows = [...new Set(pieces.map(p => p.kind))];
    let north = 0;
    for (const kind of rows) {
        const row = pieces.filter(p => p.kind === kind), deep = Math.max(...row.map(p => p.size)) * size, gap = kind === 'boulder' ? 4 : 9;
        let east = -row.reduce((s, p) => s + p.size * size + gap, 0) / 2;
        for (const p of row) {
            out.push({ piece: p.index, x: x + east + p.size * size / 2, y: y + north + deep / 2, turn: 0, scale: size });
            east += p.size * size + gap;
        }
        north += deep + 12;
    }
    return out;
}

/** How far a kind leans with the ground: plates lie on it, crests stay upright. */
const LEAN = { crag: 0.35, ledges: 0.5, tor: 0.3, slab: 0.92, boulder: 0.9 };

/**
 * Put a rock on the ground: its axes (east, north, up components), the height of its origin, and the ground over its footprint
 * in its own coordinates.
 * @returns {object|null}   null while the land isn't known
 */
export function seatRock(item, piece, land) {
    const { shape } = piece, reach = [0, 1].map(i => Math.max(Math.abs(shape.lo[i]), shape.hi[i]) * item.scale), cs = Math.cos(item.turn), sn = Math.sin(item.turn);
    // A plane through the ground under it.
    let sum = 0, sx = 0, sy = 0, xx = 0, yy = 0;
    const points = [];
    for (let j = 0; j < GROUND; j++) for (let i = 0; i < GROUND; i++) {
        const a = (i / (GROUND - 1) * 2 - 1) * reach[0], b = (j / (GROUND - 1) * 2 - 1) * reach[1], dx = a * cs - b * sn, dy = a * sn + b * cs, h = land(item.x + dx, item.y + dy);
        if (h === null) return null;
        points.push([dx, dy, h]);
        sum += h; sx += a * h; sy += b * h; xx += a * a; yy += b * b;
    }
    const mean = sum / points.length, ga = sx / xx, gb = sy / yy, gx = ga * cs - gb * sn, gy = ga * sn + gb * cs, lean = LEAN[piece.kind];
    const l = Math.hypot(lean * gx, lean * gy, 1), up = [-lean * gx / l, -lean * gy / l, 1 / l];
    // x across the ground towards `turn`, square to up.
    const along = cs * up[0] + sn * up[1], x0 = [cs - along * up[0], sn - along * up[1], -along * up[2]], lx = Math.hypot(...x0), x = x0.map(v => v / lx);
    const y = [up[1] * x[2] - up[2] * x[1], up[2] * x[0] - up[0] * x[2], up[0] * x[1] - up[1] * x[0]];
    // Upright rocks on a slope go in a little deeper: their lower side must still reach the ground.
    const h = mean - (1 - lean) * Math.hypot(gx, gy) * 0.12 * Math.max(...reach);
    const ground = new Float32Array(GROUND * GROUND);
    points.forEach(([dx, dy, gh], k) => {
        // Where the rock's own vertical through this node meets the ground, to first order.
        const i = k % GROUND, j = Math.floor(k / GROUND), a = (i / (GROUND - 1) * 2 - 1) * reach[0], b = (j / (GROUND - 1) * 2 - 1) * reach[1];
        const base = [0, 1, 2].map(m => x[m] * a + y[m] * b), under = gh - h + gx * (base[0] - dx) + gy * (base[1] - dy);
        ground[k] = (under - base[2]) / Math.max(up[2] - gx * up[0] - gy * up[1], 0.3) / item.scale;
    });
    return { ...item, h, axes: [x, y, up], ground, reach: reach.map(r => r / item.scale) };
}
