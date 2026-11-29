// @ts-nocheck
// The ground layer's meshes (ECOLOGY_FOUNDATION_PLAN.md F10): mushrooms, stones, boulders, fallen logs, stumps and
// anthills, each in PROP_LODS levels of detail, made once here as plain geometry for shared vertex and index buffers.
//
// Local axes: x along (a log's length), y up from the ground, z across. Units are metres at an instance scale of 1 for
// mushrooms; the others are unit shapes the instance scales (groundProps.wgsl.js): a stone's or boulder's diameter, a
// log's length and girth, a stump's girth and height, an anthill's width and height.
//
// A vertex: position, normal, and four bytes: the square root of its albedo (or, for surfaces the fragment shader
// paints, of a darkening near the ground: an ambient occlusion), and its surface (PROP_SURFACE).

export const PROP_LODS = 3;
/** Surfaces (a vertex's fourth byte): how groundProps.wgsl.js shadeProp paints it. */
export const PROP_SURFACE = Object.freeze({ plain: 0, spotted: 1, rock: 2, bark: 3, wood: 4, rot: 5, needles: 6, clay: 7, cactus: 8 });
/** The meshes, in the order of their draws (groundProps.wgsl.js PROP_MESH). */
export const PROP_MESHES = Object.freeze([
    'bolete', 'fly-agaric', 'chanterelle', 'russula',
    'stone-round', 'stone-angular', 'stone-flat', 'boulder-angular', 'boulder-round',
    'log-hollow', 'log-rotten', 'stump', 'anthill', 'termite-mound',
    'cactus-barrel', 'cactus-column', 'cactus-armed',
]);
/** Ribs of each cactus (groundProps.wgsl.js paints its spines along them: an instance's code is (ribs - 2) / 2). */
export const CACTUS_RIBS = Object.freeze({ 'cactus-barrel': 16, 'cactus-column': 12, 'cactus-armed': 12 });
/** Bytes per vertex: position, normal (float32x3 each), colour and surface (unorm8x4). */
export const PROP_VERTEX_BYTES = 28;
/** Where a log's axis lies over the ground, in its unit girth (a log lies a little sunk). */
export const LOG_AXIS = 0.3;

const TAU = Math.PI * 2;

// ---- deterministic noise (no Math.random: the same meshes every time) ----
function hash(x, y, z, s) {
    let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(z | 0, 1440662683) + Math.imul(s | 0, 1013904223)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}
function noise3(x, y, z, s) {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    const fx = x - ix, fy = y - iy, fz = z - iz;
    const w = t => t * t * (3 - 2 * t);
    const [u, v, t] = [w(fx), w(fy), w(fz)];
    const l = (a, b, k) => a + (b - a) * k;
    const c = (dx, dy, dz) => hash(ix + dx, iy + dy, iz + dz, s);
    return l(l(l(c(0, 0, 0), c(1, 0, 0), u), l(c(0, 1, 0), c(1, 1, 0), u), v), l(l(c(0, 0, 1), c(1, 0, 1), u), l(c(0, 1, 1), c(1, 1, 1), u), v), t);
}
const grey = g => [g, g, g];
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// ---- building ----
// A part: positions, colours (linear albedo or occlusion), surface, triangles; smooth (normals welded by position) or flat.
class Part {
    constructor(surface, flat = false) { this.surface = surface; this.flat = flat; this.p = []; this.c = []; this.i = []; }
    vertex(p, c) { this.p.push(p); this.c.push(c); return this.p.length - 1; }
    tri(a, b, c) { this.i.push(a, b, c); }
}
// A grid of rows x columns of vertices (columns wrap when closed), as quads.
function grid(part, rows, cols, at, closed = true) {
    const first = part.p.length;
    for (let r = 0; r <= rows; r++) for (let k = 0; k <= cols; k++) { const [p, c] = at(r / rows, k / cols, r, k); part.vertex(p, c); }
    for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
        const a = first + r * (cols + 1) + k, b = a + 1, d = a + cols + 1, e = d + 1;
        part.tri(a, d, b);
        part.tri(b, d, e);
    }
    return first;
}
// A surface of revolution about y: profile(t, angle) -> [radius, y, colour].
function lathe(part, rows, cols, profile) {
    return grid(part, rows, cols, (t, s) => {
        const a = s * TAU, [r, y, c] = profile(t, a);
        return [[r * Math.cos(a), y, r * Math.sin(a)], c];
    });
}
// A unit sphere (icosahedron split `level` times): directions and triangles.
function icosphere(level) {
    const t = (1 + Math.sqrt(5)) / 2;
    let v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]];
    let f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
        [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
    const unit = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
    v = v.map(unit);
    for (let s = 0; s < level; s++) {
        const mid = new Map(), next = [];
        const m = (a, b) => {
            const key = a < b ? `${a}/${b}` : `${b}/${a}`;
            if (!mid.has(key)) { v.push(unit(v[a].map((x, i) => x + v[b][i]))); mid.set(key, v.length - 1); }
            return mid.get(key);
        };
        for (const [a, b, c] of f) { const ab = m(a, b), bc = m(b, c), ca = m(c, a); next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
        f = next;
    }
    return { v, f };
}
// A rock: a sphere displaced by noise, cut by flat faces (angular), flattened, its middle over the ground.
function rock(part, level, { seed, bumps = 0.12, planes = 0, flat = 0.7, centre = 0.3, stretch = 1 }) {
    const { v, f } = icosphere(level);
    const cuts = [];
    for (let k = 0; k < planes; k++) {
        const a = hash(k, 1, 2, seed) * TAU, e = (hash(k, 3, 4, seed) - 0.3) * 1.6;
        cuts.push([[Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)], 0.72 + 0.22 * hash(k, 5, 6, seed)]);
    }
    const at = v.map(d => {
        let r = 1 + bumps * (2 * noise3(d[0] * 1.7 + 9, d[1] * 1.7, d[2] * 1.7, seed) - 1) + 0.5 * bumps * (2 * noise3(d[0] * 4.1, d[1] * 4.1 + 3, d[2] * 4.1, seed + 1) - 1);
        for (const [n, o] of cuts) { const c = d[0] * n[0] + d[1] * n[1] + d[2] * n[2]; if (c > 0.05) r = Math.min(r, o / c); }
        const p = [d[0] * r * 0.5 * stretch, d[1] * r * 0.5 * flat + centre, d[2] * r * 0.5];
        // Darker low, where it meets the ground and its own shade.
        return [p, grey(0.55 + 0.45 * smooth(-0.1, centre + 0.25 * flat, p[1]))];
    });
    if (part.flat) {
        for (const [a, b, c] of f) { const i = part.vertex(...at[a]); part.vertex(...at[b]); part.vertex(...at[c]); part.tri(i, i + 1, i + 2); }
    } else {
        const first = part.p.length;
        at.forEach(([p, c]) => part.vertex(p, c));
        for (const [a, b, c] of f) part.tri(first + a, first + b, first + c);
    }
}


// Tessellation per level of detail: around, along.
const LOD_AROUND = { mushroom: [14, 8, 5], log: [14, 8, 5], stump: [16, 9, 6], anthill: [18, 10, 6], termite: [16, 9, 6], cactus: [24, 12, 6] };
const LOD_ROWS = { cap: [6, 3, 2], stem: [4, 2, 1], log: [8, 4, 2], stump: [6, 3, 2], anthill: [9, 5, 3], termite: [12, 6, 3], cactus: [10, 5, 2] };
const LOD_SPHERE = [2, 1, 0];

// A mushroom: a stem, a cap (top and underside), sizes in metres.
function mushroom(lod, { stemH, stemR, base, capR, capH, capY, dent = 0, wave = 0, capC, gillC, stemC, surface = PROP_SURFACE.plain, funnel = false }) {
    const around = LOD_AROUND.mushroom[lod], capRows = LOD_ROWS.cap[lod], stemRows = LOD_ROWS.stem[lod];
    const stem = new Part(PROP_SURFACE.plain), top = new Part(surface), under = new Part(PROP_SURFACE.plain);
    const occlusion = y => 0.6 + 0.4 * smooth(0, 0.5 * stemH, y);
    lathe(stem, stemRows, around, t => {
        const y = t * stemH, r = stemR * (1 + (base - 1) * Math.exp(-t * 6));
        return [r, y, stemC.map(x => x * occlusion(y))];
    });
    const rim = a => capY + wave * Math.sin(5 * a + 1.3) * capR;
    if (funnel) {
        // A chanterelle: the stem widens into a funnel; its top dips in the middle.
        lathe(under, capRows, around, (t, a) => [stemR + (capR - stemR) * Math.pow(t, 1.4), stemH + (rim(a) - stemH) * Math.pow(t, 0.7), gillC]);
        lathe(top, capRows, around, (t, a) => [capR * (1 - t), rim(a) + (capH - dent) * Math.sin(t * Math.PI * 0.5) * (1 - t) - dent * t, capC]);
    } else {
        lathe(under, Math.max(1, capRows - 2), around, (t, a) => [capR * 0.97 - (capR * 0.97 - stemR) * t, rim(a) - 0.06 * capH + 0.05 * capH * t, gillC]);
        lathe(top, capRows, around, (t, a) => {
            const r = capR * Math.cos(t * Math.PI * 0.5);
            const y = rim(a) + capH * Math.sin(t * Math.PI * 0.5) - dent * smooth(0.6, 1, t);
            return [Math.max(r, 0), y, capC];
        });
    }
    return [stem, top, under];
}

function logMesh(lod, hollow, seed) {
    const around = LOD_AROUND.log[lod], rows = LOD_ROWS.log[lod];
    const outer = new Part(PROP_SURFACE.bark), ends = new Part(hollow ? PROP_SURFACE.wood : PROP_SURFACE.rot), inner = new Part(PROP_SURFACE.rot);
    // Tapering toward the top, lumpy where branches were, its ends broken off ragged; it sags a little into the ground.
    const outerR = (t, a) => 0.5 * (1 - 0.3 * t + 0.1 * (noise3(t * 6, Math.cos(a) * 1.5, Math.sin(a) * 1.5, seed) - 0.5));
    const innerR = (t, a) => outerR(t, a) * 0.7 * (1 + 0.16 * (noise3(t * 4 + 7, Math.cos(a) * 2, Math.sin(a) * 2, seed + 3) - 0.5));
    const ragged = (t, a) => (t === 0 ? 1 : -1) * 0.035 * Math.pow(noise3(Math.cos(a) * 3, Math.sin(a) * 3, t * 5, seed + 9), 2) * 2;
    const sag = t => -0.06 * Math.sin(t * Math.PI);
    const at = (t, a, r) => [t - 0.5 + (t === 0 || t === 1 ? ragged(t, a) : 0), LOG_AXIS + sag(t) + r * Math.cos(a), r * Math.sin(a)];
    // Darker underneath, where it lies on the ground.
    const occ = a => grey(0.45 + 0.55 * smooth(-1, 0.3, Math.cos(a)));
    grid(outer, rows, around, (t, s) => { const a = s * TAU; return [at(t, a, outerR(t, a)), occ(a)]; });
    if (hollow) {
        grid(inner, rows, around, (t, s) => { const a = s * TAU; return [at(t, a, innerR(t, a)), grey(0.5)]; });
        // The ends: rings from the bark in to the hollow.
        for (const t of [0, 1]) grid(ends, 1, around, (r, s) => { const a = s * TAU; return [at(t, a, r === 0 ? outerR(t, a) : innerR(t, a)), grey(0.8)]; });
    } else {
        for (const t of [0, 1]) grid(ends, 1, around, (r, s) => {
            const a = s * TAU, p = at(t, a, outerR(t, a) * (1 - r));
            p[0] += (t ? -0.03 : 0.03) * r;
            return [p, grey(0.75)];
        });
    }
    return hollow ? [outer, inner, ends] : [outer, ends];
}

function stumpMesh(lod) {
    const around = LOD_AROUND.stump[lod], rows = LOD_ROWS.stump[lod];
    const side = new Part(PROP_SURFACE.bark), top = new Part(PROP_SURFACE.wood);
    // Root flares low down, five of them; the cut a little slanted.
    const radius = (y, a) => 0.5 * (1 + 0.55 * Math.exp(-Math.max(y, 0) * 7) * (0.45 + 0.55 * Math.pow(0.5 + 0.5 * Math.cos(5 * a + 0.7), 2)))
        * (1 + 0.04 * (noise3(Math.cos(a) * 2, y * 4, Math.sin(a) * 2, 7) - 0.5));
    const cut = a => 1 + 0.06 * Math.cos(a - 0.4);
    lathe(side, rows, around, (t, a) => { const y = -0.05 + t * (cut(a) + 0.05); return [radius(Math.pow(t, 1.6) * cut(a), a), y, grey(0.55 + 0.45 * smooth(-0.05, 0.4, y))]; });
    lathe(top, Math.max(1, rows - 3), around, (t, a) => [radius(cut(a), a) * (1 - t), cut(a) + 0.015 * t, grey(0.9)]);
    return [side, top];
}

function anthillMesh(lod) {
    const around = LOD_AROUND.anthill[lod], rows = LOD_ROWS.anthill[lod];
    const mound = new Part(PROP_SURFACE.needles);
    // A low dome that meets the ground flat at its rim, lumpy with what the ants heap on it.
    lathe(mound, rows, around, (t, a) => {
        const u = 1 - t;
        const lump = noise3(Math.cos(a) * 3, t * 5, Math.sin(a) * 3, 11) - 0.5;
        const r = 0.5 * u * (1 + 0.1 * (noise3(Math.cos(a) * 1.5, 2, Math.sin(a) * 1.5, 12) - 0.5));
        const y = Math.pow(Math.max(1 - u * u, 0), 1.15) * (1 + 0.12 * lump) - 0.03 * u;
        return [r, y, grey(0.55 + 0.45 * smooth(-0.05, 0.4, y))];
    });
    return [mound];
}

// A termite mound: a clay spire, fluted and lumpy, a buttress or two at its foot, its top rounded.
function termiteMesh(lod) {
    const around = LOD_AROUND.termite[lod], rows = LOD_ROWS.termite[lod];
    const spire = new Part(PROP_SURFACE.clay), parts = [];
    // The main spire, lumpy and fluted, and two lower chimneys leaning off its flanks.
    const spireOf = (part, height, seed) => lathe(part, rows, around, (t, a) => {
        const flutes = 0.16 * Math.cos(4 * a + 2.5 * t + seed) + 0.1 * Math.cos(7 * a + seed);
        const lump = noise3(Math.cos(a) * 3, t * 7, Math.sin(a) * 3, 31 + seed) - 0.5;
        const buttress = 0.5 * Math.exp(-t * 6) * Math.pow(0.5 + 0.5 * Math.cos(3 * a + seed), 3);
        let r = 0.5 * (Math.pow(1 - t, 0.7) * (1 + flutes * (0.3 + t) + 0.45 * lump) + buttress) + 0.03 * (1 - t);
        r *= t > 0.96 ? (1 - t) / 0.04 : 1;
        return [Math.max(r, 0), height * t - 0.03, grey(0.55 + 0.45 * smooth(-0.03, 0.3, height * t))];
    });
    spireOf(spire, 1, 0);
    for (const [dx, dz, h, seed] of [[0.22, 0.1, 0.62, 3], [-0.16, -0.2, 0.45, 7]]) {
        const chimney = new Part(PROP_SURFACE.clay);
        spireOf(chimney, h, seed);
        // Narrower, off the main spire's flank, leaning out a little as it rises.
        for (const q of chimney.p) { q[0] = q[0] * 0.45 + dx * (1 + 0.6 * q[1]); q[2] = q[2] * 0.45 + dz * (1 + 0.6 * q[1]); }
        parts.push(chimney);
    }
    return [spire, ...parts];
}

// A tube swept along a path of points (m), its radius at each (ribbed: ribs, depth), closed round at its end.
function sweep(part, path, radius, around, ribs, depth, colour) {
    const ring = [];
    for (let i = 0; i < path.length; i++) {
        const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
        const t = b.map((x, k) => x - a[k]), l = Math.hypot(...t) || 1, T = t.map(x => x / l);
        const R = Math.abs(T[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        let U = [T[1] * R[2] - T[2] * R[1], T[2] * R[0] - T[0] * R[2], T[0] * R[1] - T[1] * R[0]];
        const ul = Math.hypot(...U); U = U.map(x => x / ul);
        const V = [T[1] * U[2] - T[2] * U[1], T[2] * U[0] - T[0] * U[2], T[0] * U[1] - T[1] * U[0]];
        ring.push({ p: path[i], U, V, r: radius[i] });
    }
    grid(part, ring.length - 1, around, (rt, s, r) => {
        const g = ring[r], a = s * TAU, rr = g.r * (1 + depth * Math.cos(ribs * a));
        return [g.p.map((x, k) => x + rr * (Math.cos(a) * g.U[k] + Math.sin(a) * g.V[k])), colour(g.p[1])];
    });
}
// The cacti: a barrel and a column are unit shapes (an instance's width, height); the armed one is in metres (a
// saguaro some 3 m tall), scaled evenly.
function cactusMesh(name, lod) {
    const around = LOD_AROUND.cactus[lod], rows = LOD_ROWS.cactus[lod];
    const body = new Part(PROP_SURFACE.cactus);
    const occ = h => y => grey(0.55 + 0.45 * smooth(-0.02, 0.25 * h, y));
    if (name === 'cactus-barrel') {
        lathe(body, rows, around, (t, a) => [0.5 * Math.pow(Math.sin(Math.PI * (0.08 + 0.84 * Math.min(t, 0.999))), 0.6) * (1 + 0.07 * Math.cos(16 * a)) * (t >= 1 ? 0 : 1),
            t - 0.05 + 0.04 * Math.max(0, t - 0.9) * 10 * -1, occ(1)(t)]);
        return [body];
    }
    if (name === 'cactus-column') {
        lathe(body, rows, around, (t, a) => {
            const top = t > 0.9 ? Math.sqrt(Math.max(0, 1 - ((t - 0.9) / 0.1) ** 2)) : 1;
            return [0.5 * (1 + 0.06 * Math.cos(12 * a)) * top, t - 0.03, occ(1)(t)];
        });
        return [body];
    }
    // The armed one: a trunk with a rounded top, and two arms that leave it sideways and turn up.
    const steps = Math.max(2, rows);
    const trunk = [], trunkR = [];
    for (let i = 0; i <= steps; i++) { const y = -0.1 + 3.3 * i / steps; trunk.push([0, y, 0]); trunkR.push(0.2); }
    for (let i = 1; i <= 3; i++) { const u = i / 3; trunk.push([0, 3.2 + 0.18 * Math.sin(u * Math.PI / 2), 0]); trunkR.push(0.2 * Math.cos(u * Math.PI / 2 * 0.97)); }
    sweep(body, trunk, trunkR, around, 12, 0.06, occ(3.2));
    const arms = [];
    for (const [side, from, top] of [[1, 1.3, 2.4], [-1, 1.8, 2.75]]) {
        const arm = new Part(PROP_SURFACE.cactus), path = [], r = [];
        const elbow = Math.max(3, Math.round(steps / 2));
        for (let i = 0; i <= elbow; i++) {
            const u = i / elbow, a = u * Math.PI / 2;
            path.push([side * (0.05 + 0.35 * (1 - Math.cos(a))), from + 0.35 * Math.sin(a) - 0.05, 0]);
            r.push(0.13);
        }
        const up = Math.max(2, Math.round(steps / 2));
        for (let i = 1; i <= up; i++) { path.push([side * 0.4, from + 0.3 + (top - from - 0.3) * i / up, 0]); r.push(0.13); }
        for (let i = 1; i <= 2; i++) { const u = i / 2; path.push([side * 0.4, top + 0.12 * Math.sin(u * Math.PI / 2), 0]); r.push(0.13 * Math.cos(u * Math.PI / 2 * 0.95)); }
        sweep(arm, path, r, Math.max(5, Math.round(around * 0.7)), 10, 0.06, occ(3.2));
        arms.push(arm);
    }
    return [body, ...arms];
}

const RED = [0.50, 0.035, 0.022], WHITE = [0.62, 0.60, 0.53];
/** The parts of one mesh at one level of detail. */
function meshParts(name, lod) {
    switch (name) {
        case 'bolete': return mushroom(lod, { stemH: 0.075, stemR: 0.017, base: 1.45, capR: 0.058, capH: 0.032, capY: 0.072, capC: [0.25, 0.135, 0.055], gillC: [0.42, 0.39, 0.15], stemC: [0.50, 0.44, 0.33] });
        case 'fly-agaric': return mushroom(lod, { stemH: 0.12, stemR: 0.011, base: 1.8, capR: 0.062, capH: 0.026, capY: 0.118, capC: RED, gillC: WHITE, stemC: WHITE, surface: PROP_SURFACE.spotted });
        case 'chanterelle': return mushroom(lod, { stemH: 0.022, stemR: 0.007, base: 1.1, capR: 0.032, capH: 0.012, capY: 0.042, dent: 0.009, wave: 0.12, capC: [0.62, 0.36, 0.045], gillC: [0.58, 0.34, 0.05], stemC: [0.58, 0.36, 0.06], funnel: true });
        case 'russula': return mushroom(lod, { stemH: 0.045, stemR: 0.012, base: 1.1, capR: 0.048, capH: 0.012, capY: 0.048, dent: 0.006, capC: [0.42, 0.06, 0.08], gillC: [0.66, 0.62, 0.50], stemC: [0.64, 0.62, 0.56] });
        case 'stone-round': { const p = new Part(PROP_SURFACE.rock); rock(p, LOD_SPHERE[lod], { seed: 1, bumps: 0.1, flat: 0.72, centre: 0.25 }); return [p]; }
        case 'stone-angular': { const p = new Part(PROP_SURFACE.rock, true); rock(p, LOD_SPHERE[lod], { seed: 2, bumps: 0.08, planes: 7, flat: 0.8, centre: 0.28 }); return [p]; }
        case 'stone-flat': { const p = new Part(PROP_SURFACE.rock, true); rock(p, LOD_SPHERE[lod], { seed: 3, bumps: 0.08, planes: 4, flat: 0.4, centre: 0.12, stretch: 1.2 }); return [p]; }
        case 'boulder-angular': { const p = new Part(PROP_SURFACE.rock, true); rock(p, LOD_SPHERE[lod], { seed: 4, bumps: 0.14, planes: 9, flat: 0.78, centre: 0.22 }); return [p]; }
        case 'boulder-round': { const p = new Part(PROP_SURFACE.rock); rock(p, LOD_SPHERE[lod], { seed: 5, bumps: 0.16, flat: 0.68, centre: 0.18 }); return [p]; }
        case 'log-hollow': return logMesh(lod, true, 21);
        case 'log-rotten': return logMesh(lod, false, 22);
        case 'stump': return stumpMesh(lod);
        case 'anthill': return anthillMesh(lod);
        case 'termite-mound': return termiteMesh(lod);
        case 'cactus-barrel': case 'cactus-column': case 'cactus-armed': return cactusMesh(name, lod);
        default: throw new Error(`no prop mesh ${name}`);
    }
}

// Normals: per triangle when flat, else summed over the triangles about each position (welded across seams and poles).
function normalsOf(part) {
    const n = part.p.map(() => [0, 0, 0]);
    const key = p => p.map(x => Math.round(x * 1e5)).join(',');
    const keys = part.flat ? null : part.p.map(key);
    const sum = new Map();
    for (let k = 0; k < part.i.length; k += 3) {
        const [a, b, c] = [part.i[k], part.i[k + 1], part.i[k + 2]].map(i => part.p[i]);
        const u = b.map((x, i) => x - a[i]), v = c.map((x, i) => x - a[i]);
        const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        for (const i of [part.i[k], part.i[k + 1], part.i[k + 2]]) {
            if (part.flat) { n[i] = f; continue; }
            const s = sum.get(keys[i]) ?? [0, 0, 0];
            sum.set(keys[i], s.map((x, j) => x + f[j]));
        }
    }
    return n.map((x, i) => {
        const v = part.flat ? x : sum.get(keys[i]) ?? [0, 1, 0];
        const l = Math.hypot(...v) || 1;
        return v.map(y => y / l);
    });
}

/**
 * Every mesh at every level of detail in one vertex buffer (ArrayBuffer, PROP_VERTEX_BYTES a vertex) and one index
 * buffer (Uint16Array), and each one's draw: { mesh, lod, firstIndex, indexCount, baseVertex }, mesh-major.
 */
export function buildPropMeshes() {
    const vertices = [], indices = [], draws = [];
    let vertexCount = 0;
    PROP_MESHES.forEach((name, mesh) => {
        for (let lod = 0; lod < PROP_LODS; lod++) {
            const baseVertex = vertexCount, firstIndex = indices.length;
            let local = 0;
            for (const part of meshParts(name, lod)) {
                const normals = normalsOf(part);
                part.p.forEach((p, i) => vertices.push({ p, n: normals[i], c: part.c[i], s: part.surface }));
                for (const i of part.i) indices.push(local + i);
                local += part.p.length;
            }
            if (local > 65535) throw new Error(`prop mesh ${name} has too many vertices for 16-bit indices`);
            vertexCount += local;
            draws.push({ mesh, lod, name, firstIndex, indexCount: indices.length - firstIndex, baseVertex });
        }
    });
    const data = new ArrayBuffer(vertices.length * PROP_VERTEX_BYTES);
    const f = new Float32Array(data), b = new Uint8Array(data);
    vertices.forEach((v, k) => {
        const o = k * PROP_VERTEX_BYTES;
        f.set([...v.p, ...v.n], o / 4);
        const c = v.c.map(x => Math.round(Math.sqrt(Math.min(Math.max(x, 0), 1)) * 255));
        b.set([...c, v.s], o + 24);
    });
    // Index buffers are copied in multiples of 4 bytes.
    const index = new Uint16Array(indices.length + (indices.length & 1));
    index.set(indices);
    return { vertices: data, vertexCount: vertices.length, indices: index, draws };
}
