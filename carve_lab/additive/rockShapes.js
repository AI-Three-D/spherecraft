// The shapes of free-standing rocks: what a library piece is made of.
//
// A rock is a few blocks. A block is convex, bounded by planes, and all blocks
// of a rock share the directions of the same bedding and joints, as rock that
// broke in place does. The shader (rockField.wgsl.js) joins them and adds the
// beds, cracks and roughness.
//
// Metres, z up, the ground at z = 0. Below the ground a rock goes straight
// down: how deep it has to reach depends on the slope it is put on.

/** Planes per block at most, and floats per block and plane in the table. */
export const MAX_PLANES = 14;
export const BLOCK_FLOATS = 8;          // centre x, y, z, radius, first plane, planes, tint, unused
export const PLANE_FLOATS = 4;          // normal, distance from the centre
/** Below this height a rock is extruded downwards, metres. */
export const ROOT = 0.3;

/** A small deterministic generator: rng() in 0..1, rng(a, b) in a..b. */
export function random(seed) {
    let a = (Math.imul(seed, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
    return (lo = 0, hi = 1) => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return lo + (hi - lo) * (((t ^ (t >>> 14)) >>> 0) / 4294967296);
    };
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map(v => v / l); };
const mix = (...terms) => [0, 1, 2].map(i => terms.reduce((s, [k, v]) => s + k * v[i], 0));
const DEG = Math.PI / 180;

/**
 * Directions of a rock's bedding and two sets of joints.
 * dip: how far the beds are tilted; strike: the level direction in them, from x. `a` runs along the strike, `c` down the beds, `b` across them.
 */
export function rockFrame({ dip, strike = 0, skew = 0 }) {
    const s = strike * DEG, d = dip * DEG;
    const b = [-Math.sin(d) * Math.sin(s), Math.sin(d) * Math.cos(s), Math.cos(d)], a0 = [Math.cos(s), Math.sin(s), 0], c = cross(b, a0);
    return { a: norm(mix([Math.cos(skew * DEG), a0], [Math.sin(skew * DEG), c])), b, c };
}

/** A block: half sizes along the frame's a, c and b; `cuts` corners broken off, each a share of the corner. */
function block(rng, frame, centre, [ha, hc, hb], { jitter = 0.1, cuts = 4, cut = [0.66, 0.9], level = false, tint = rng() } = {}) {
    const planes = [], { a, b, c } = frame, noise = () => [rng(-1, 1), rng(-1, 1), rng(-1, 1)];
    for (const [axis, half] of [[a, ha], [c, hc], [b, hb]]) for (const side of [-1, 1]) planes.push({ n: norm(mix([side, axis], [axis === b ? 0.35 * jitter : jitter, noise()])), d: half * rng(0.88, 1.08) });
    for (let i = 0; i < cuts; i++) {
        const side = () => (rng() < 0.5 ? -1 : 1), n = norm(mix([side() * rng(0.35, 1), a], [side() * rng(0.35, 1), c], [level ? rng(-0.12, 0.2) : side() * rng(0.05, 0.9), b]));
        planes.push({ n, d: (Math.abs(dot(n, a)) * ha + Math.abs(dot(n, c)) * hc + Math.abs(dot(n, b)) * hb) * rng(...cut) });
    }
    return finish(centre, planes, tint);
}

function finish(centre, planes, tint) {
    const points = corners(planes), along = (i, f) => f(...points.map(p => p[i]));
    return { centre, planes, tint, radius: Math.max(...points.map(p => Math.hypot(...p))), lo: [0, 1, 2].map(i => along(i, Math.min)), hi: [0, 1, 2].map(i => along(i, Math.max)) };
}

/** Corners of a convex block: where three planes meet inside all others. */
function corners(planes) {
    const out = [];
    for (let i = 0; i < planes.length; i++) for (let j = i + 1; j < planes.length; j++) {
        const ij = cross(planes[i].n, planes[j].n);
        for (let k = j + 1; k < planes.length; k++) {
            const det = dot(ij, planes[k].n);
            if (Math.abs(det) < 1e-4) continue;
            const p = mix([planes[k].d / det, ij], [planes[i].d / det, cross(planes[j].n, planes[k].n)], [planes[j].d / det, cross(planes[k].n, planes[i].n)]);
            if (planes.every(q => dot(q.n, p) < q.d + 1e-3)) out.push(p);
        }
    }
    return out;
}

/** Cut a block's upper end to an edge or a point, off its middle. */
function pointed(rng, frame, b, [ha, hc, hb]) {
    const up = frame.c[2] > 0 ? 1 : -1, off = rng(-0.6, 0.6), planes = [...b.planes];
    for (const side of [-1, 1]) {
        const lean = rng(0.5, 1.7), n = norm(mix([side * lean, frame.a], [up, frame.c], [rng(-0.5, 0.5), frame.b]));
        // Through a point near the top, to one side.
        planes.push({ n, d: dot(n, mix([off * ha, frame.a], [up * hc * rng(0.8, 1), frame.c], [rng(-0.4, 0.4) * hb, frame.b])) });
    }
    return finish(b.centre, planes, b.tint);
}

/** Thin beds standing on end: jagged crests. */
function crag(rng) {
    const long = rng(12, 25), high = rng(6, 13), frame = rockFrame({ dip: rng(58, 80), skew: rng(-14, 14) }), blocks = [], peak = rng(-0.45, 0.45);
    const count = Math.round(long / 1.35);
    for (let i = 0; i < count; i++) {
        const t = (i + rng(0.1, 0.9)) / count * 2 - 1, away = Math.abs(t - peak) / (1 + Math.abs(peak)), h = high * (1 - 0.78 * away ** 1.25) * rng(0.5, 1.05);
        const centre = [t * long / 2, rng(-0.15, 0.15) * long * (1 - 0.5 * away), 0.3 * h], half = [rng(1.2, 3.4), 0.85 * h, rng(0.45, 1.5)];
        blocks.push(pointed(rng, frame, block(rng, frame, centre, half, { cuts: 4, cut: [0.5, 0.82], jitter: 0.14 }), half));
    }
    return { frame, blocks, bed: rng(0.6, 1.2), ledge: 0.14, crack: 0.45, round: 0.06, rough: 1.1, rim: 0.3 * long };
}

/** Tilted beds in steps: steep on one side, a ramp on the other. */
function ledges(rng) {
    const long = rng(10, 22), frame = rockFrame({ dip: rng(9, 27), skew: rng(-18, 18) }), blocks = [], layers = Math.round(rng(3, 6.4));
    let b = -0.6, from = -long / 2, to = long / 2, depth = long * rng(0.34, 0.55), back = 0;
    for (let k = 0; k < layers; k++) {
        const thick = rng(0.8, 2.5) * (k === 0 ? 1.4 : 1), parts = Math.max(1, Math.round((to - from) / rng(4, 9)));
        for (let i = 0; i < parts; i++) {
            const w = (to - from) / parts, u = from + (i + 0.5) * w, centre = mix([u, frame.a], [back + rng(-0.5, 0.5), frame.c], [b + thick / 2, frame.b]);
            blocks.push(block(rng, frame, centre, [w / 2 * rng(0.9, 1.04), depth / 2 * rng(0.82, 1.1), thick / 2 * rng(0.96, 1.06)], { cuts: 4, level: true, cut: [0.7, 0.94], jitter: 0.08 }));
        }
        b += thick * rng(0.9, 1);
        // Upper beds have lost their ends, never their middle: nothing hangs in the air.
        const lost = (to - from) * rng(0.06, 0.34), left = rng();
        from += lost * left; to -= lost * (1 - left);
        const cut = depth * rng(0.08, 0.3);
        depth -= cut; back += cut * rng(-0.5, 0.25);
    }
    return { frame, blocks, bed: rng(0.35, 0.8), ledge: 0.2, crack: 0.8, round: 0.09, rough: 0.8, rim: 0.3 * long };
}

/** Piles of rounded blocks with level joints. */
function tor(rng) {
    const frame = rockFrame({ dip: rng(0, 9), strike: rng(0, 360), skew: rng(-12, 12) }), blocks = [], piles = Math.round(rng(1.6, 4.4)), spread = rng(3, 5);
    for (let p = 0; p < piles; p++) {
        const at = [(p - (piles - 1) / 2) * spread * rng(0.85, 1.2), rng(-2, 2)], levels = Math.round(rng(1.6, 4.4));
        let z = -0.8, size = rng(2.2, 3.7);
        for (let k = 0; k < levels; k++) {
            const hb = rng(0.75, 1.5) * (k === 0 ? 1.4 : 1);
            blocks.push(block(rng, frame, [at[0] + rng(-0.5, 0.5), at[1] + rng(-0.5, 0.5), z + hb], [size * rng(0.85, 1.15), size * rng(0.75, 1.1), hb], { cuts: 5, cut: [0.7, 0.9], jitter: 0.12 }));
            z += 2 * hb * 0.97;
            size *= rng(0.72, 1);
        }
    }
    return { frame, blocks, bed: rng(1.2, 2.2), ledge: 0.1, crack: 0.35, round: 0.55, rough: 0.7, rim: 4 };
}

/**
 * Low plates of rock with soil on them. uneven 0: one level; 1: plates stand up to a few metres above each other.
 */
function slab(rng, uneven) {
    const reach = rng(7, 17), frame = rockFrame({ dip: rng(0, 1.2 + 3.5 * uneven), strike: rng(0, 360), skew: rng(-16, 16) }), blocks = [], level = rng(0.8, 1.7);
    const plate = (x, y, ha, hc, top) => {
        const hb = (top + 3) / 2;
        blocks.push(block(rng, frame, [x, y, top - hb], [ha, hc, hb], { cuts: 6, level: true, cut: [0.62, 0.92], jitter: 0.07 }));
    };
    plate(0, 0, reach * rng(0.62, 0.8), reach * rng(0.45, 0.66), level);
    const count = Math.round(rng(4, 8) + 3 * uneven), turn = rng(0, 6.28);
    for (let i = 0; i < count; i++) {
        const angle = turn + (i + rng(-0.3, 0.3)) / count * 2 * Math.PI, d = reach * rng(0.35, 0.78), size = reach * rng(0.2, 0.42);
        // Most plates near the main level, a few well above it, some below.
        const step = rng() < 0.25 ? -rng(0.1, 0.5) : 3.2 * rng() ** 2.2;
        plate(Math.cos(angle) * d, 0.8 * Math.sin(angle) * d, size, size * rng(0.6, 1), Math.max(0.45, level + uneven * step + rng(-0.1, 0.12)));
    }
    return { frame, blocks, bed: rng(0.3, 0.65), ledge: 0.16, crack: 0.7, round: 0.1, rough: 0.65, rim: 0.2 * reach, soil: blocks[0].centre[2] + blocks[0].hi[2] + rng(0.12, 0.34) + 0.2 * uneven };
}

/** A single loose block, partly buried. */
function boulder(rng) {
    const size = rng(0.7, 2), frame = rockFrame({ dip: rng(0, 50), strike: rng(0, 360), skew: rng(-20, 20) });
    const blocks = [block(rng, frame, [0, 0, 0.4 * size], [size * rng(0.8, 1.2), size * rng(0.65, 1), size * rng(0.5, 0.85)], { cuts: 8, cut: [0.6, 0.85], jitter: 0.16 })];
    return { frame, blocks, bed: 0.6, ledge: 0.05, crack: 0, round: 0.1 + 0.1 * rng(), rough: 0.5, rim: 0.5 };
}

/** Every piece of the library: what it is, and the seed it is made from. `uneven` only for slabs. */
export const ROCKS = Object.freeze([
    ...[11, 12, 13, 14, 15, 16, 17].map(seed => ({ kind: 'crag', seed })),
    ...[21, 22, 23, 24, 25, 26, 27, 28].map(seed => ({ kind: 'ledges', seed })),
    ...[31, 32, 33, 34].map(seed => ({ kind: 'tor', seed })),
    ...[0, 0.12, 0.3, 0.5, 0.75, 1].map((uneven, i) => ({ kind: 'slab', seed: 41 + i, uneven })),
    ...[51, 52, 53, 54].map(seed => ({ kind: 'boulder', seed })),
]);
export const KINDS = Object.freeze(['crag', 'ledges', 'tor', 'slab', 'boulder']);
const MAKERS = { crag, ledges, tor, slab, boulder };

/**
 * A piece's shape and the box it fits in.
 * @param {{ kind: string, seed: number, uneven?: number }} rock
 */
export function makeRock({ kind, seed, uneven = 0 }) {
    const shape = MAKERS[kind](random(seed), uneven), apron = kind === 'boulder' ? 0 : 0.42, pad = apron ? 1.7 : 0.6;
    const lo = [Infinity, Infinity, -shape.rim], hi = [-Infinity, -Infinity, -Infinity];
    for (const b of shape.blocks) for (let i = 0; i < 3; i++) {
        if (i < 2) lo[i] = Math.min(lo[i], b.centre[i] + b.lo[i] - pad);
        hi[i] = Math.max(hi[i], b.centre[i] + b.hi[i] + (i < 2 ? pad : 0.7));
    }
    return { kind, seed, uneven, soil: null, apron, ...shape, lo, hi };
}

/** Blocks and planes as the shader reads them. */
export function packBlocks({ blocks }) {
    const planes = blocks.reduce((s, b) => s + b.planes.length, 0), out = new Float32Array(blocks.length * BLOCK_FLOATS + planes * PLANE_FLOATS);
    let at = blocks.length * BLOCK_FLOATS;
    blocks.forEach((b, i) => {
        out.set([...b.centre, b.radius, at, b.planes.length, b.tint, 0], i * BLOCK_FLOATS);
        for (const p of b.planes) { out.set([...p.n, p.d], at); at += PLANE_FLOATS; }
    });
    return out;
}
