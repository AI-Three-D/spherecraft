// Mesh assembly for procedural trees: a vertex/index builder, branch tubes on rotation-minimising frames, leaf and
// needle-spray primitives, crown ambient occlusion from a leaf-area density grid, and packing to the GPU layout.
//
// GPU vertex (TREE_VERTEX_STRIDE = 24 bytes, indexed, uint32 indices):
//   0  unorm16x4  position in the mesh's box (xyz), branch phase (w)
//   8  snorm8x4   normal (xyz; leaves carry a bent normal: leaf normal blended toward the crown's outward direction)
//  12  unorm8x4   albedo (rgb), ambient occlusion (a)
//  16  unorm8x4   kind/3 (0 bark, 1 leaf, 2 needles, 3 frond), branch sway, leaf flutter (bark: radius code),
//                 translucency (bark: style / BARK_STYLES)
//  20  unorm16x2  bark u (around the branch), bark v (metres along it / 64)
export const TREE_VERTEX_STRIDE = 24;
export const KIND = Object.freeze({ bark: 0, leaf: 1, needle: 2, frond: 3 });
/** Bark styles are packed as style / BARK_STYLES (forestShading.wgsl.js barkStyleOf). */
export const BARK_STYLES = 15;

export const v3 = {
    add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
    sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
    mul: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
    mad: (a, b, s) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s],
    dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
    cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
    len: a => Math.hypot(a[0], a[1], a[2]),
    norm: a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
    lerp: (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
};
/** Any unit vector perpendicular to n. */
export function perpendicular(n) {
    const a = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    return v3.norm(v3.cross(a, n));
}
/** Rotate v about unit axis k by angle (Rodrigues). */
export function rotate(v, k, angle) {
    const c = Math.cos(angle), s = Math.sin(angle);
    const kv = v3.cross(k, v), d = v3.dot(k, v) * (1 - c);
    return [v[0] * c + kv[0] * s + k[0] * d, v[1] * c + kv[1] * s + k[1] * d, v[2] * c + kv[2] * s + k[2] * d];
}
export function makeRandom(seed) {
    let a = seed >>> 0;
    const next = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    next.range = (lo, hi) => lo + (hi - lo) * next();
    next.signed = () => next() * 2 - 1;
    next.pick = list => list[Math.floor(next() * list.length) % list.length];
    return next;
}

export class MeshBuilder {
    constructor() {
        this.p = []; this.n = []; this.c = []; this.ao = []; this.k = []; this.uv = []; this.ph = []; this.idx = [];
    }
    get count() { return this.ao.length; }
    /** a: {kind, sway, flutter, thick, u, v, phase, ao, color} */
    vertex(p, n, a) {
        this.p.push(p[0], p[1], p[2]);
        this.n.push(n[0], n[1], n[2]);
        this.c.push(a.color[0], a.color[1], a.color[2]);
        this.ao.push(a.ao ?? 1);
        this.k.push(a.kind ?? 0, a.sway ?? 0, a.flutter ?? 0, a.thick ?? 0);
        this.uv.push(a.u ?? 0, a.v ?? 0);
        this.ph.push(a.phase ?? 0);
        return this.ao.length - 1;
    }
    tri(a, b, c) { this.idx.push(a, b, c); }
    quad(a, b, c, d) { this.idx.push(a, b, c, a, c, d); }

    /**
     * A tube along points[i] with radii[i] (or radiusAt(i, angle)). Rotation-minimising frames avoid twisting.
     * attrs(i) gives the per-ring attributes (sway, phase, ao, color). Ends taper to a point when the last radius is 0.
     */
    tube(points, radii, sides, attrs, { radiusAt = null, vStart = 0, capBase = false } = {}) {
        const count = points.length;
        if (count < 2) return;
        let t0 = v3.norm(v3.sub(points[1], points[0]));
        let normal = perpendicular(t0);
        let v = vStart;
        let prevRing = null;
        for (let i = 0; i < count; i++) {
            const t = i === 0 ? t0 : i === count - 1 ? v3.norm(v3.sub(points[i], points[i - 1]))
                : v3.norm(v3.sub(points[i + 1], points[i - 1]));
            if (i > 0) {
                // Double reflection (Wang et al. 2008) keeps the frame from twisting along the curve.
                const step = v3.sub(points[i], points[i - 1]);
                const c1 = v3.dot(step, step) || 1e-9;
                const rL = v3.sub(normal, v3.mul(step, 2 * v3.dot(step, normal) / c1));
                const tL = v3.sub(t0, v3.mul(step, 2 * v3.dot(step, t0) / c1));
                const v2 = v3.sub(t, tL);
                const c2 = v3.dot(v2, v2) || 1e-9;
                normal = v3.norm(v3.sub(rL, v3.mul(v2, 2 * v3.dot(v2, rL) / c2)));
                v += v3.len(step);
            }
            t0 = t;
            const binormal = v3.cross(t, normal);
            const a = attrs(i);
            const ring = [];
            for (let s = 0; s <= sides; s++) {
                const ang = (s / sides) * Math.PI * 2;
                const dir = v3.add(v3.mul(normal, Math.cos(ang)), v3.mul(binormal, Math.sin(ang)));
                const r = radiusAt ? radiusAt(i, ang) : radii[i];
                ring.push(this.vertex(v3.mad(points[i], dir, r), dir, { ...a, kind: KIND.bark, u: s / sides, v: v / 64 }));
            }
            if (prevRing) for (let s = 0; s < sides; s++) this.quad(prevRing[s], prevRing[s + 1], ring[s + 1], ring[s]);
            prevRing = ring;
        }
        if (capBase) {
            const a = attrs(0);
            const c = this.vertex(points[0], v3.mul(t0, -1), { ...a, kind: KIND.bark });
            void c;
        }
    }

    /**
     * A leaf: base at p, pointing along dir, lying across side, width w, length l. fold lifts its halves along the
     * normal. nBent is the shading normal (shared by the four vertices).
     */
    leaf(p, dir, side, l, w, nBent, a, fold = 0.25, shape = 0.42, round = false) {
        const n = v3.norm(v3.cross(side, dir));
        if (round === 'lobed') {
            // An oak's leaf: obovate, three or four round lobes a side with sinuses between, a short base; a fan of
            // triangles from the stalk along the outline (both sides). uv as the kite's.
            const outline = [[0.18, 0.4], [0.32, 0.24], [0.48, 0.66], [0.62, 0.4], [0.8, 0.7], [1.0, 0]];
            const base0 = this.vertex(p, nBent, { ...a, u: 0.5, v: 0 });
            const side1 = outline.map(([t, f]) => this.vertex(v3.add(v3.mad(v3.mad(p, dir, l * t), side, w * 0.5 * f), v3.mul(n, w * fold * f)), nBent, { ...a, u: 0.5 + 0.5 * f, v: t / 64 }));
            const side2 = outline.map(([t, f]) => (f === 0 ? side1[side1.length - 1] : this.vertex(v3.add(v3.mad(v3.mad(p, dir, l * t), side, -w * 0.5 * f), v3.mul(n, w * fold * f)), nBent, { ...a, u: 0.5 - 0.5 * f, v: t / 64 })));
            for (let i = 0; i + 1 < side1.length; i++) { this.tri(base0, side1[i], side1[i + 1]); this.tri(base0, side2[i + 1], side2[i]); }
            return;
        }
        if (round === 'palmate') {
            // Five lobes from the stalk (a maple's): their tips at 70, 38 and 0 degrees from the midrib, the sinuses between
            // them a little under half way; a fan of triangles from the stalk. uv as the kite's.
            const ang = [-1.22, -0.66, -0.35, 0, 0.35, 0.66, 1.22];
            const reach = [0.55, 0.86, 0.45, 1, 0.45, 0.86, 0.55];
            const base = this.vertex(p, nBent, { ...a, u: 0.5, v: 0 });
            const ring = ang.map((t, i) => {
                const d = v3.add(v3.mul(dir, Math.cos(t)), v3.mul(side, Math.sin(t) * w / l));
                const q = v3.add(v3.mad(p, d, l * reach[i] * 0.95), v3.mul(n, w * fold * Math.abs(Math.sin(t))));
                const along = Math.cos(t) * reach[i], across = Math.sin(t) * reach[i] * w / l;
                return this.vertex(q, nBent, { ...a, u: 0.5 + 0.5 * Math.max(-1, Math.min(1, across / (w * 0.5 / l))), v: along / 64 });
            });
            for (let i = 0; i + 1 < ring.length; i++) this.tri(base, ring[i], ring[i + 1]);
            return;
        }
        if (round) {
            // Six corners, widest past the middle (obovate, as oak's and beech's): two pairs, at a quarter and 0.6 of
            // its length; uv as the kite's.
            const at = (t, f, u) => {
                const lift = v3.mul(n, w * fold * Math.abs(f));
                return this.vertex(v3.add(v3.mad(v3.mad(p, dir, l * t), side, w * 0.5 * f), lift), nBent, { ...a, u, v: t / 64 });
            };
            const b0 = this.vertex(p, nBent, { ...a, u: 0.5, v: 0 });
            const r1 = at(0.25, 0.72, 1), l1 = at(0.25, -0.72, 0), r2 = at(0.6, 1, 1), l2 = at(0.6, -1, 0);
            const tip = this.vertex(v3.mad(p, dir, l), nBent, { ...a, u: 0.5, v: 1 / 64 });
            this.tri(b0, r1, l1); this.tri(l1, r1, r2); this.tri(l1, r2, l2); this.tri(l2, r2, tip);
            return;
        }
        const mid = v3.mad(p, dir, l * shape);
        const lift = v3.mul(n, w * fold);
        // uv: across (0.5 on the midrib, 0 and 1 at the widest), along (0 at the stalk, 1 at the tip; stored / 64 as
        // the bark's metres are): the shader paints the midrib, veins and margin from them (forestShading treeLeaf).
        const i0 = this.vertex(p, nBent, { ...a, u: 0.5, v: 0 });
        const i1 = this.vertex(v3.add(v3.mad(mid, side, w * 0.5), lift), nBent, { ...a, u: 1, v: shape / 64 });
        const i2 = this.vertex(v3.mad(p, dir, l), nBent, { ...a, u: 0.5, v: 1 / 64 });
        const i3 = this.vertex(v3.add(v3.mad(mid, side, -w * 0.5), lift), nBent, { ...a, u: 0, v: shape / 64 });
        this.tri(i0, i1, i2);
        this.tri(i0, i2, i3);
    }

    /**
     * A ribbon (needle spray, brush, frond leaflet strip) along points with widths, lying across sides[i]. needleUV: uv
     * carries (0 at one edge, 0.5 on the axis, 1 at the other; metres along / 64), for the needles the shader cuts
     * (forestShading.wgsl.js treeNeedleFace).
     */
    ribbon(points, sides, widths, normals, attrs, fold = 0, needleUV = false, roll = 0, core = 1) {
        let prev = null, along = 0;
        for (let i = 0; i < points.length; i++) {
            if (i > 0) along += v3.len(v3.sub(points[i], points[i - 1]));
            const a = attrs(i);
            const half = widths[i] * 0.5;
            const lift = v3.mul(normals[i], fold * half);
            // (Across as a share of the half-width: 0 and 1 at the edges, so the shader's needles end at them.)
            const uv = u => (needleUV ? { u: 0.5 + 0.5 * Math.sign(u), v: along / 64 } : {});
            // roll: edge normals turned toward the sides (a round brush, not a flat blade); core: the axis's occlusion.
            const nl = roll ? v3.norm(v3.mad(normals[i], sides[i], -roll)) : normals[i];
            const nr = roll ? v3.norm(v3.mad(normals[i], sides[i], roll)) : normals[i];
            const l = this.vertex(v3.add(v3.mad(points[i], sides[i], -half), lift), nl, { ...a, ...uv(-half) });
            const c = this.vertex(points[i], normals[i], { ...a, ...uv(0), ao: (a.ao ?? 1) * core });
            const r = this.vertex(v3.add(v3.mad(points[i], sides[i], half), lift), nr, { ...a, ...uv(half) });
            if (prev) { this.quad(prev[0], prev[1], c, l); this.quad(prev[1], prev[2], r, c); }
            prev = [l, c, r];
        }
    }

    /** Pack into the GPU layout. Returns { vertices: ArrayBuffer, indices: Uint32Array, box: {min, size} }. */
    pack() {
        const n = this.count;
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) {
            const x = this.p[i * 3 + j];
            if (x < min[j]) min[j] = x;
            if (x > max[j]) max[j] = x;
        }
        const size = [0, 1, 2].map(j => Math.max(max[j] - min[j], 1e-3));
        const buffer = new ArrayBuffer(n * TREE_VERTEX_STRIDE);
        const u16 = new Uint16Array(buffer), i8 = new Int8Array(buffer), u8 = new Uint8Array(buffer);
        const q16 = x => Math.max(0, Math.min(65535, Math.round(x * 65535)));
        const q8 = x => Math.max(0, Math.min(255, Math.round(x * 255)));
        const s8 = x => Math.max(-127, Math.min(127, Math.round(x * 127)));
        for (let i = 0; i < n; i++) {
            const o = i * TREE_VERTEX_STRIDE;
            for (let j = 0; j < 3; j++) u16[o / 2 + j] = q16((this.p[i * 3 + j] - min[j]) / size[j]);
            u16[o / 2 + 3] = q16(this.ph[i] - Math.floor(this.ph[i]));
            const nl = Math.hypot(this.n[i * 3], this.n[i * 3 + 1], this.n[i * 3 + 2]) || 1;
            for (let j = 0; j < 3; j++) i8[o + 8 + j] = s8(this.n[i * 3 + j] / nl);
            i8[o + 11] = 0;
            for (let j = 0; j < 3; j++) u8[o + 12 + j] = q8(Math.pow(Math.max(0, this.c[i * 3 + j]), 1 / 2.2));
            u8[o + 15] = q8(this.ao[i]);
            u8[o + 16] = q8(this.k[i * 4] / 3);
            for (let j = 1; j < 4; j++) u8[o + 16 + j] = q8(this.k[i * 4 + j]);
            // A ring's closing vertex keeps u = 1 (not 0), so its last facet does not run the pattern backwards.
            const u = this.uv[i * 2];
            u16[o / 2 + 10] = q16(u === 1 ? 1 : u - Math.floor(u));
            u16[o / 2 + 11] = q16(Math.min(1, this.uv[i * 2 + 1]));
        }
        // Triangles by kind: bark first, then opaque foliage (leaves, fronds), then needles (cut in the shader). Each part
        // is drawn by its own pipeline (forestDraw.wgsl.js), so only the needles' discard costs early depth testing.
        const part = t => { const k = this.k[this.idx[t * 3] * 4]; return k === KIND.bark ? 0 : k === KIND.needle ? 2 : 1; };
        const tris = this.idx.length / 3, sorted = new Uint32Array(this.idx.length), parts = [0, 0, 0];
        for (let t = 0; t < tris; t++) parts[part(t)] += 3;
        const at = [0, parts[0], parts[0] + parts[1]];
        for (let t = 0; t < tris; t++) {
            const p = part(t);
            sorted.set(this.idx.slice(t * 3, t * 3 + 3), at[p]);
            at[p] += 3;
        }
        return { vertices: buffer, indices: sorted, box: { min, size }, vertexCount: n, indexCount: this.idx.length, parts };
    }
}

/**
 * Leaf-area density on a grid over the crown, for ambient occlusion: blobs of leaf area (clusters) are splatted,
 * and occlusion at a point is the sky-weighted transmittance through the grid.
 */
export class DensityGrid {
    constructor(min, max, cell) {
        this.min = min;
        this.cell = cell;
        this.dim = [0, 1, 2].map(j => Math.max(2, Math.min(96, Math.ceil((max[j] - min[j]) / cell))));
        this.data = new Float32Array(this.dim[0] * this.dim[1] * this.dim[2]);
    }
    _index(x, y, z) { return (z * this.dim[1] + y) * this.dim[0] + x; }
    /** Add leaf area (m²) spread over a sphere of radius r. */
    splat(p, r, area) {
        const c = this.cell, lo = [0, 1, 2].map(j => Math.max(0, Math.floor((p[j] - r - this.min[j]) / c)));
        const hi = [0, 1, 2].map(j => Math.min(this.dim[j] - 1, Math.floor((p[j] + r - this.min[j]) / c)));
        const cells = [];
        let total = 0;
        for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) {
            const q = [this.min[0] + (x + 0.5) * c, this.min[1] + (y + 0.5) * c, this.min[2] + (z + 0.5) * c];
            const d = v3.len(v3.sub(q, p)) / Math.max(r, c * 0.5);
            if (d >= 1.2) continue;
            const w = Math.max(0, 1.2 - d);
            cells.push([this._index(x, y, z), w]);
            total += w;
        }
        if (!total) return;
        const volume = c * c * c;
        for (const [i, w] of cells) this.data[i] += area * w / total / volume;
    }
    sample(p, outside = 0) {
        const f = [0, 1, 2].map(j => (p[j] - this.min[j]) / this.cell - 0.5);
        if (f.some((x, j) => x < -0.5 || x > this.dim[j] - 0.5)) return outside;
        for (let j = 0; j < 3; j++) f[j] = Math.max(0, Math.min(this.dim[j] - 1, f[j]));
        const i = f.map(Math.floor), t = f.map((x, j) => x - i[j]);
        const at = (dx, dy, dz) => this.data[this._index(Math.min(i[0] + dx, this.dim[0] - 1), Math.min(i[1] + dy, this.dim[1] - 1), Math.min(i[2] + dz, this.dim[2] - 1))];
        const l = (a, b, s) => a + (b - a) * s;
        return l(l(l(at(0, 0, 0), at(1, 0, 0), t[0]), l(at(0, 1, 0), at(1, 1, 0), t[0]), t[1]),
            l(l(at(0, 0, 1), at(1, 0, 1), t[0]), l(at(0, 1, 1), at(1, 1, 1), t[0]), t[1]), t[2]);
    }
}

// Sky directions for occlusion, weighted toward the zenith; a few below the horizon see the ground (dark).
const AO_DIRECTIONS = (() => {
    const dirs = [];
    const golden = Math.PI * (3 - Math.sqrt(5));
    const count = 18;
    for (let i = 0; i < count; i++) {
        const y = 1 - (i + 0.5) / count * 1.25; // from the zenith to a little below the horizon
        const r = Math.sqrt(Math.max(0, 1 - y * y));
        const a = i * golden;
        dirs.push({ d: [Math.cos(a) * r, y, Math.sin(a) * r], w: y > 0 ? 0.35 + 0.65 * y : 0.12 });
    }
    return dirs;
})();

/**
 * Ambient occlusion over the whole grid: at each cell, the sky-weighted transmittance through the leaf-area density
 * (G = 0.5), marched cell by cell (nearest cell). Returns a DensityGrid-shaped grid of occlusion for sample().
 */
export function bakeOcclusionGrid(grid, { extinction = 0.5, maxDistance = 14 } = {}) {
    const [nx, ny, nz] = grid.dim, data = grid.data, c = grid.cell;
    const out = new DensityGrid([0, 0, 0], [0, 0, 0], c);
    out.min = grid.min; out.dim = grid.dim; out.data = new Float32Array(data.length);
    const steps = Math.max(2, Math.min(40, Math.ceil(maxDistance / c)));
    const dirs = AO_DIRECTIONS.map(({ d, w }) => ({ d, w }));
    const weights = dirs.reduce((s, x) => s + x.w, 0);
    for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
        let sum = 0;
        for (const { d, w } of dirs) {
            let tau = 0, px = x + 0.5, py = y + 0.5, pz = z + 0.5;
            for (let s = 0; s < steps; s++) {
                px += d[0]; py += d[1]; pz += d[2];
                const ix = px | 0, iy = py | 0, iz = pz | 0;
                if (px < 0 || py < 0 || pz < 0 || ix >= nx || iy >= ny || iz >= nz) break;
                tau += data[(iz * ny + iy) * nx + ix];
            }
            sum += w * Math.exp(-tau * c * extinction);
        }
        out.data[(z * ny + y) * nx + x] = sum / weights;
    }
    return out;
}
