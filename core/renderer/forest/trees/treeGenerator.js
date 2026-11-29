// Archetype meshes from tree skeletons: three geometric LODs that keep leaf area (fewer, larger leaves), the same
// branches thinned by level, and ambient occlusion baked from the crown's own leaf-area density.
//
// LOD0 is for the nearest trees (a few tens of metres), LOD1 to about 60 m, LOD2 to the impostors.
import { DensityGrid, KIND, MeshBuilder, bakeOcclusionGrid, makeRandom, perpendicular, rotate, v3 } from './treeMesh.js';
import { growSkeleton } from './treeSkeleton.js';
import { SPECIES } from './species.js';

export const TREE_LODS = 3;
const UP = [0, 1, 0];
// Tube sides by branch level (0 trunk .. 4 twig) and LOD; 0 skips the branch.
const SIDES = [[14, 8, 6], [8, 5, 4], [6, 4, 3], [4, 3, 0], [0, 0, 0]];
const STUB_SIDES = [3, 3, 0];

function hashString(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
}

/** Leaf area of a foliage element (m²), for the density grid. */
function elementArea(e) {
    if (e.type === 'cluster') return e.n * e.leafL * e.leafW * 0.5;
    if (e.type === 'tuft') return e.n * e.len * e.width * 0.8;
    let length = 0;
    for (let i = 1; i < e.points.length; i++) length += v3.len(v3.sub(e.points[i], e.points[i - 1]));
    return length * e.width;
}
function elementCenter(e) {
    return e.type === 'spray' ? e.points[Math.floor(e.points.length / 2)] : e.c;
}

function bakeOcclusion(sk) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const grow = p => { for (let j = 0; j < 3; j++) { min[j] = Math.min(min[j], p[j]); max[j] = Math.max(max[j], p[j]); } };
    for (const e of sk.foliage) grow(elementCenter(e));
    for (const b of sk.branches) for (const p of b.points) grow(p);
    for (let j = 0; j < 3; j++) { min[j] -= 1.5; max[j] += 1.5; }
    const cell = Math.max(0.45, Math.min(1.5, sk.crown.radius / 6));
    const grid = new DensityGrid(min, max, cell);
    for (const e of sk.foliage) grid.splat(elementCenter(e), Math.max(cell * 0.75, (e.r ?? e.width * 2) * 1.1), elementArea(e));
    const ao = bakeOcclusionGrid(grid, { maxDistance: Math.max(6, sk.crown.radius * 2.5) });
    for (const e of sk.foliage) e.ao = ao.sample(elementCenter(e), 1);
    for (const b of sk.branches) b.ao = b.points.map(p => ao.sample(p, 1));
    return ao;
}

/** Clusters merged on a grid (LOD2): leaf area, colour, occlusion and direction kept per cell. */
function mergeClusters(foliage, cell) {
    const cells = new Map();
    for (const e of foliage) {
        if (e.type !== 'cluster') continue;
        const key = e.c.map(x => Math.floor(x / cell)).join(',');
        let m = cells.get(key);
        if (!m) cells.set(key, m = { ...e, c: [0, 0, 0], out: [0, 0, 0], color: [0, 0, 0], ao: 0, n: 0, count: 0, r: cell * 0.42 });
        const w = e.n;
        m.c = v3.mad(m.c, e.c, w); m.out = v3.mad(m.out, e.out, w); m.color = v3.mad(m.color, e.color, w);
        m.ao += e.ao * w; m.n += e.n; m.count++;
    }
    return [...cells.values()].map(m => ({ ...m, c: v3.mul(m.c, 1 / m.n), out: v3.norm(m.out), color: v3.mul(m.color, 1 / m.n), ao: m.ao / m.n }));
}

function barkColor(species, b, R) {
    const base = species.barkColor;
    const v = 1 + R.signed() * 0.08;
    if (b.style === 5) return [0.22 * v, 0.2 * v, 0.18 * v];
    if (b.level >= 3 && species.family !== 'palm') return base.map((x, i) => x * v * [0.85, 0.85, 0.8][i]);
    return base.map(x => x * v);
}

function meshBranches(mesh, sk, lod, species) {
    const R = makeRandom(9137 + lod);
    sk.branches.forEach(b => {
        const sides = b.style === 5 ? STUB_SIDES[lod] : SIDES[Math.min(b.level, 4)][lod];
        if (!sides) return;
        // Branch thinner than 1.5 cm at LOD1, 4 cm at LOD2: gone (its foliage stays).
        const r0 = b.radii[0];
        if ((lod === 1 && r0 < 0.03 && b.level > 1) || (lod === 2 && r0 < 0.06 && b.level > 0)) return;
        let points = b.points, radii = b.radii, ao = b.ao, sway = b.sway;
        if (lod === 2 && points.length > 4) {
            const keep = points.map((_, i) => i % 2 === 0 || i === points.length - 1);
            points = points.filter((_, i) => keep[i]); radii = radii.filter((_, i) => keep[i]);
            ao = ao.filter((_, i) => keep[i]); sway = sway.filter((_, i) => keep[i]);
        }
        // The trunk: finer rings near the base for flare and buttresses.
        if (b.level === 0) {
            const fine = [points[0]], fr = [radii[0]], fa = [ao[0]], fs = [sway[0]];
            for (let i = 1; i < points.length; i++) {
                const p0 = points[i - 1], p1 = points[i];
                const sub = p1[1] < 3.5 && lod < 2 ? 3 : 1;
                for (let k = 1; k <= sub; k++) {
                    const t = k / sub;
                    fine.push(v3.lerp(p0, p1, t)); fr.push(radii[i - 1] + (radii[i] - radii[i - 1]) * t);
                    fa.push(ao[i - 1] + (ao[i] - ao[i - 1]) * t); fs.push(sway[i - 1] + (sway[i] - sway[i - 1]) * t);
                }
            }
            points = fine; radii = fr; ao = fa; sway = fs;
        }
        const color = barkColor(species, b, R);
        const style = b.style ?? species.barkStyle;
        const buttress = b.level === 0 ? b.buttress : null;
        const flare = b.level === 0 ? (b.flare ?? 0) : 0;
        const phaseShift = R() * 6.283;
        const radiusAt = (i, ang) => {
            const y = points[i][1];
            let r = radii[i] * (1 + flare * Math.exp(-(y + 0.6) / 0.9));
            if (buttress) {
                const lobe = Math.pow(Math.max(0, Math.cos(buttress.count * (ang + phaseShift) / 2) ** 2), 6);
                r += buttress.strength * radii[0] * lobe * Math.exp(-Math.max(0, y) / buttress.height) * (y < buttress.height * 2 ? 1 : 0);
            }
            return r;
        };
        mesh.tube(points, radii, sides, i => {
            let st = style, col = color;
            if (b.upperStyle && points[i][1] > b.upperStyle.from) {
                const t = Math.min(1, (points[i][1] - b.upperStyle.from) / 3);
                st = t > 0.5 ? b.upperStyle.style : style;
                col = v3.lerp(color, [0.42, 0.19, 0.075], t);
            }
            return { color: col, ao: 0.25 + 0.75 * ao[i], sway: sway[i], phase: b.phase, thick: st / 8, flutter: 0 };
        }, { radiusAt: (b.level === 0 || flare) ? radiusAt : null });
    });
}

function meshCluster(mesh, e, lod) {
    const R = makeRandom(e.seed);
    const n = lod === 0 ? e.n : lod === 1 ? Math.max(2, Math.round(e.n / 4)) : 3;
    const scale = Math.sqrt(e.n / n) * (lod === 2 ? 0.9 : 1);
    const out = e.out;
    for (let i = 0; i < n; i++) {
        // Leaves on the cluster's outer, lit side.
        let off = v3.norm([R.signed(), R.signed(), R.signed()]);
        if (v3.dot(off, out) < -0.2) off = v3.mad(off, out, -1.4 * v3.dot(off, out));
        off = v3.norm(off);
        const radius = e.r * (0.5 + 0.5 * Math.sqrt(R())) * (lod === 2 ? 0.7 : 1);
        const p = v3.mad(e.c, off, radius);
        const flat = e.flat ?? 0;
        const nLeaf = v3.norm(v3.add(v3.add(v3.mul(UP, e.up + flat), v3.mul(out, 0.6 * (1 - flat))),
            [R.signed() * (0.6 - 0.4 * flat), R.signed() * 0.3, R.signed() * (0.6 - 0.4 * flat)]));
        let dir = v3.sub(v3.add(off, [R.signed() * 0.7, 0, R.signed() * 0.7]), v3.mul(nLeaf, v3.dot(off, nLeaf)));
        if (v3.len(dir) < 1e-3) dir = perpendicular(nLeaf);
        dir = v3.norm(v3.sub(dir, v3.mul(nLeaf, v3.dot(dir, nLeaf))));
        const side = v3.norm(v3.cross(dir, nLeaf));
        const bent = v3.norm(v3.add(v3.mul(nLeaf, 0.3), v3.mul(v3.norm(v3.add(out, v3.mul(off, 0.5))), 0.7)));
        const shell = Math.max(0, v3.dot(off, out)) * (radius / e.r);
        const ao = e.ao * (0.72 + 0.28 * shell);
        const v = 0.85 + 0.3 * R();
        const yellow = R() < 0.08 ? [1.25, 1.12, 0.6] : [1, 1, 1];
        const color = e.color.map((x, j) => x * v * yellow[j]);
        const L = e.leafL * scale * (0.8 + 0.4 * R()), W = e.leafW * scale * (0.8 + 0.4 * R());
        mesh.leaf(v3.mad(p, dir, -L * 0.45), dir, side, L, W, bent,
            { kind: KIND.leaf, color, ao, sway: e.sway, phase: e.phase + R() * 0.05, flutter: 1, thick: 0.75 }, e.fold);
    }
}

function meshSpray(mesh, e, lod, kind) {
    let points = e.points, width = e.width;
    if (lod === 1) {
        if (!e.main && e.lodKeep > 0.55) return;
        width *= e.main ? 1.25 : 1.6;
        if (points.length > 3) points = [points[0], points[Math.floor(points.length / 2)], points[points.length - 1]];
    } else if (lod === 2) {
        if (e.frond) { if (e.lodKeep > 0.4) return; width *= 2.3; }
        else if (!e.main) return;
        else width = width * 1.3 + 1.1;
        if (points.length > 2) points = [points[0], points[Math.floor(points.length / 2)], points[points.length - 1]];
    }
    const R = makeRandom(e.seed);
    const sides = [], normals = [], widths = [];
    for (let i = 0; i < points.length; i++) {
        const d = v3.norm(v3.sub(points[Math.min(i + 1, points.length - 1)], points[Math.max(i - 1, 0)]));
        let side = v3.cross(d, UP);
        if (v3.len(side) < 0.2) side = v3.cross(d, e.out);
        side = v3.norm(side);
        const nr = v3.norm(v3.cross(side, d));
        const up = nr[1] < 0 ? v3.mul(nr, -1) : nr;
        sides.push(side);
        normals.push(v3.norm(v3.add(v3.add(v3.mul(up, 0.35), v3.mul(e.out, 0.65)), [0, 0.25, 0])));
        const t = i / Math.max(1, points.length - 1);
        widths.push(width * (e.frond ? (1 - 0.6 * t) : (0.75 + 0.5 * Math.sin(Math.PI * Math.min(1, 0.2 + t)))));
    }
    const n = points.length;
    mesh.ribbon(points, sides, widths, normals, i => {
        const t = i / Math.max(1, n - 1);
        const color = e.tipColor ? v3.lerp(e.color, e.tipColor, Math.pow(t, 3) * 0.6) : e.color;
        return { kind, color: color.map(x => x * (0.9 + 0.2 * R())), ao: e.ao * (0.8 + 0.2 * t), sway: e.sway,
            phase: e.phase, flutter: kind === KIND.frond ? 0.6 : 0.3, thick: kind === KIND.frond ? 0.6 : 0.35 };
    }, e.fold ?? 0);
}

function meshTuft(mesh, e, lod) {
    const R = makeRandom(e.seed);
    const n = lod === 0 ? e.n : lod === 1 ? Math.max(3, Math.round(e.n / 2.5)) : 2;
    const widthScale = lod === 0 ? 1 : lod === 1 ? 1.7 : 4.5;
    const axis = e.dir, side0 = perpendicular(axis);
    for (let i = 0; i < n; i++) {
        const roll = (i / n) * 6.283 + R() * 0.5;
        const spread = lod === 2 ? 0.25 : 0.55 + R() * 0.35;
        const d = v3.norm(v3.add(v3.mul(axis, Math.cos(spread)), v3.mul(rotate(side0, axis, roll), Math.sin(spread))));
        const len = e.len * (0.75 + 0.5 * R()) * (lod === 2 ? 1.1 : 1);
        const base = v3.mad(e.c, d, -len * 0.15);
        const tip = v3.mad(base, d, len);
        const side = v3.norm(v3.cross(d, v3.norm(v3.add(e.out, [0, 0.3, 0]))));
        const nrm = v3.norm(v3.add(v3.mul(e.out, 0.7), v3.mul(d, 0.3)));
        const w = e.width * widthScale;
        mesh.ribbon([base, tip], [side, side], [w * 0.6, w], [nrm, nrm], () => ({
            kind: KIND.needle, color: e.color.map(x => x * (0.88 + 0.24 * R())), ao: e.ao * (0.8 + 0.2 * R()),
            sway: e.sway, phase: e.phase, flutter: 0.3, thick: 0.35,
        }), lod === 2 ? 0.3 : 0.1);
    }
}

function meshFoliage(mesh, sk, lod) {
    const clusters = sk.foliage.filter(e => e.type === 'cluster');
    if (lod === 2 && clusters.length) {
        const r = clusters.reduce((s, e) => s + e.r, 0) / clusters.length;
        for (const e of mergeClusters(clusters, Math.max(1.0, r * 2.6))) meshCluster(mesh, e, lod);
    }
    for (const e of sk.foliage) {
        if (lod === 2 && e.type === 'cluster') continue;
        if (e.type === 'cluster') meshCluster(mesh, e, lod);
        else if (e.type === 'tuft') meshTuft(mesh, e, lod);
        else meshSpray(mesh, e, lod, e.frond ? KIND.frond : KIND.needle);
    }
}

/**
 * Build one archetype: { key, variant, lods: [packed mesh x3], height, crownRadius, crownBase, radius (bounding) }.
 */
export function buildArchetype(key, variant = 0) {
    const species = SPECIES[key];
    if (!species) throw new Error(`Unknown species ${key}`);
    const sk = growSkeleton(species, hashString(`${key}/${variant}`));
    bakeOcclusion(sk);
    const lods = [];
    for (let lod = 0; lod < 3; lod++) {
        const mesh = new MeshBuilder();
        meshBranches(mesh, sk, lod, species);
        meshFoliage(mesh, sk, lod);
        lods.push(mesh.pack());
    }
    const box = lods[0].box;
    const top = box.min[1] + box.size[1];
    // The radius the foliage fills (85th percentile of its horizontal reach, by leaf area): what density models use.
    const reach = sk.foliage.map(e => { const c = elementCenter(e); return [Math.hypot(c[0], c[2]), elementArea(e)]; }).sort((a, b) => a[0] - b[0]);
    const totalArea = reach.reduce((s, r) => s + r[1], 0);
    let acc = 0, crownFill = reach.length ? reach[reach.length - 1][0] : 1;
    for (const [r, a] of reach) { acc += a; if (acc >= 0.85 * totalArea) { crownFill = r; break; } }
    const radius = Math.max(Math.abs(box.min[0]), Math.abs(box.min[0] + box.size[0]), Math.abs(box.min[2]), Math.abs(box.min[2] + box.size[2]));
    return {
        key, variant, species, lods, height: top, crownRadius: radius, crownFill: Math.max(0.8, crownFill), crownBase: sk.crown.base,
        // The bounding sphere about the crown's middle (for culling), in archetype metres.
        center: [0, (box.min[1] + top) / 2, 0], sphere: Math.hypot(radius, (top - box.min[1]) / 2),
        triangles: lods.map(l => l.indexCount / 3),
    };
}
