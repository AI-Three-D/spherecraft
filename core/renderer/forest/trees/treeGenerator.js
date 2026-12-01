// Archetype meshes from tree skeletons: three geometric LODs that keep leaf area (fewer, larger leaves), the same
// branches thinned by level, and ambient occlusion baked from the crown's own leaf-area density.
//
// LOD0 is for the nearest trees (a few tens of metres), LOD1 to about 60 m, LOD2 to the impostors.
import { BARK_STYLES, DensityGrid, KIND, MeshBuilder, bakeOcclusionGrid, makeRandom, perpendicular, rotate, v3 } from './treeMesh.js';
import { growSkeleton } from './treeSkeleton.js';
import { FOREST_GROWN, FORMS, SPECIES } from './species.js';

export const TREE_LODS = 3;
const UP = [0, 1, 0];
// Tube sides by branch level (0 trunk .. 4 twig) and LOD; 0 skips the branch.
const SIDES = [[14, 8, 6], [8, 5, 3], [6, 3, 3], [4, 3, 0], [0, 0, 0]];
const STUB_SIDES = [3, 3, 0];

function hashString(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
}

/** Leaf area of a foliage element (m²), for the density grid. */
function elementArea(e) {
    if (e.type === 'cluster') return e.n * e.leafL * e.leafW * 0.5;
    if (e.type === 'brush') return brushLength(e) * e.radius * 3;
    let length = 0;
    for (let i = 1; i < e.points.length; i++) length += v3.len(v3.sub(e.points[i], e.points[i - 1]));
    return length * e.width;
}
function elementCenter(e) {
    return e.points ? e.points[Math.floor(e.points.length / 2)] : e.c;
}
function brushLength(e) {
    let length = 0;
    for (let i = 1; i < e.points.length; i++) length += v3.len(v3.sub(e.points[i], e.points[i - 1]));
    return length;
}
/** m points evenly along a polyline. */
function resample(points, m) {
    const L = [0];
    for (let i = 1; i < points.length; i++) L.push(L[i - 1] + v3.len(v3.sub(points[i], points[i - 1])));
    const total = L[L.length - 1] || 1, out = [];
    let j = 1;
    for (let k = 0; k < m; k++) {
        const want = total * k / (m - 1);
        while (j < points.length - 1 && L[j] < want) j++;
        const t = Math.max(0, Math.min(1, (want - L[j - 1]) / Math.max(L[j] - L[j - 1], 1e-6)));
        out.push(v3.lerp(points[j - 1], points[j], t));
    }
    return out;
}

function bakeOcclusion(sk) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const grow = p => { for (let j = 0; j < 3; j++) { min[j] = Math.min(min[j], p[j]); max[j] = Math.max(max[j], p[j]); } };
    for (const e of sk.foliage) grow(elementCenter(e));
    for (const b of sk.branches) for (const p of b.points) grow(p);
    for (let j = 0; j < 3; j++) { min[j] -= 1.5; max[j] += 1.5; }
    const cell = Math.max(0.45, Math.min(1.5, sk.crown.radius / 6));
    const grid = new DensityGrid(min, max, cell);
    for (const e of sk.foliage) grid.splat(elementCenter(e), Math.max(cell * 0.75, (e.r ?? (e.radius ? brushLength(e) * 0.5 : e.width * 2)) * 1.1), elementArea(e));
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
    // Pine's thin bark on its upper trunk, limbs and shoots: orange to red-brown.
    if (b.style === 6) return [0.3 * v, 0.15 * v, 0.072 * v];
    if (b.level >= 3 && species.family !== 'palm') return base.map((x, i) => x * v * [0.85, 0.85, 0.8][i]);
    return base.map(x => x * v);
}

function meshBranches(mesh, sk, lod, species) {
    const R = makeRandom(9137 + lod);
    sk.branches.forEach(b => {
        // (A thin stem, a shrub's, takes fewer sides than a trunk: about one a centimetre of radius at LOD0.)
        let sides = b.style === 5 ? STUB_SIDES[lod] : SIDES[Math.min(b.level, 4)][lod];
        if (b.level === 0 && sides) sides = Math.min(sides, Math.max(5, Math.round(b.radii[0] * 120 / (lod + 1))));
        if (!sides) return;
        // Branches under about a pixel where a LOD is drawn are gone (their foliage stays): thinner than 4.5 cm at LOD1
        // (12-30 m), 9 cm at LOD2 (30-80 m). (Their bark had outweighed the broadleaves' leaves there.)
        const r0 = b.radii[0];
        if ((lod === 1 && r0 < 0.045 && b.level > 1) || (lod === 2 && r0 < 0.09 && b.level > 0)) return;
        let points = b.points, radii = b.radii, ao = b.ao, sway = b.sway;
        // Fewer rings far off: every other one on limbs and branches at LOD1, every second (trunk) or third at LOD2.
        const every = lod === 2 ? (b.level === 0 ? 2 : 3) : lod === 1 && b.level >= 1 ? 2 : 1;
        if (every > 1 && points.length > 3) {
            const keep = points.map((_, i) => i % every === 0 || i === points.length - 1);
            points = points.filter((_, i) => keep[i]); radii = radii.filter((_, i) => keep[i]);
            ao = ao.filter((_, i) => keep[i]); sway = sway.filter((_, i) => keep[i]);
        }
        // The trunk: finer rings near the base for flare and buttresses.
        if (b.level === 0) {
            const fine = [points[0]], fr = [radii[0]], fa = [ao[0]], fs = [sway[0]];
            for (let i = 1; i < points.length; i++) {
                const p0 = points[i - 1], p1 = points[i];
                const sub = p1[1] < 3.5 && lod < 2 && !(species.params.stems > 1) ? 3 : 1;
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
        // The bark pattern's scale follows the branch's radius at its start (forestShading.wgsl.js barkRadiusOf).
        const radiusCode = Math.max(0, Math.min(1, Math.log2(Math.max(radii[0], 0.004) / 0.004) / 10));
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
                // Pine's plates (8) carry the share turned to the upper bark as a fraction (forestShading barkPineUpper),
                // which the shader breaks into patches; another style switches.
                st = style === 8 && b.upperStyle.style === 6 ? 8 + 0.9 * t : t > 0.5 ? b.upperStyle.style : style;
                col = v3.lerp(color, b.upperStyle.color ?? [0.34, 0.165, 0.075], t);
            }
            return { color: col, ao: 0.25 + 0.75 * ao[i], sway: sway[i], phase: b.phase, thick: st / BARK_STYLES, flutter: radiusCode };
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
        // (The nearest trees' leaves have a rounded outline; farther ones the kite.)
        mesh.leaf(v3.mad(p, dir, -L * 0.45), dir, side, L, W, bent,
            { kind: KIND.leaf, color, ao, sway: e.sway, phase: e.phase + R() * 0.05, flutter: 1, thick: 0.75 }, e.fold, 0.42,
            lod === 0 ? (e.leafShape === 'palmate' || e.leafShape === 'lobed' ? e.leafShape : true) : false);
    }
}

function meshSpray(mesh, e, lod, kind) {
    let points = e.points, width = e.width;
    if (lod === 1) {
        if (!e.main && e.lodKeep > 0.4) return;
        width *= e.main ? 1.3 : 1.85;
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
            phase: e.phase, flutter: kind === KIND.frond ? 0.6 : 0.3, thick: kind === KIND.frond ? 0.6 : 0.3 };
    }, e.fold ?? 0, kind === KIND.needle);
}

/**
 * A brush (a pine shoot's needles): crossed ribbons along the shoot, rolled about it, their edges serrated by needle
 * tips, tapering to the shoot's tip; seen from any side, a fuzzy cylinder. Fewer, wider ribbons on the farther LODs
 * (and a share of the brushes, by rank), so the crown keeps its needle area.
 */
function meshBrush(mesh, e, lod) {
    // Farther LODs keep a share of the brushes (by rank), wider, with fewer rings: LOD1 about a third of LOD0's
    // triangles, LOD2 under a tenth (the needles are under a pixel there; the cut draws their outline).
    // (Kept share x ribbons x width: LOD1 0.58, LOD2 0.53 of LOD0's needle area, so the crowns and their shadows stay
    // as dense.)
    if ((lod === 1 && e.lodKeep > 0.5) || (lod === 2 && e.lodKeep > 0.25)) return;
    const R = makeRandom(e.seed);
    const widen = lod === 0 ? 1 : lod === 1 ? 1.75 : 3.2;
    const m = lod === 0 ? 3 : 2;
    const pts = resample(e.points, m);
    const ribbons = lod === 0 ? 3 : 2;
    const roll0 = R() * Math.PI;
    const d0 = v3.norm(v3.sub(pts[m - 1], pts[0]));
    const across0 = perpendicular(d0);
    for (let rb = 0; rb < ribbons; rb++) {
        const across = rotate(across0, d0, roll0 + rb * Math.PI / ribbons);
        const sides = [], normals = [], widths = [];
        for (let i = 0; i < m; i++) {
            const t = i / (m - 1);
            const d = v3.norm(v3.sub(pts[Math.min(i + 1, m - 1)], pts[Math.max(i - 1, 0)]));
            const side = v3.norm(v3.sub(across, v3.mul(d, v3.dot(across, d))));
            sides.push(side);
            const nr = v3.norm(v3.cross(side, d));
            const up = nr[1] < 0 ? v3.mul(nr, -1) : nr;
            normals.push(v3.norm(v3.add(v3.add(v3.mul(up, 0.3), v3.mul(e.out, 0.7)), [0, 0.2, 0])));
            // Even along the shoot (a cylinder of needles), rounding off over its last fifth.
            const env = t < 0.1 ? 0.75 + 0.25 * t / 0.1 : 1 - 0.55 * Math.pow(Math.max(0, (t - 0.8) / 0.2), 2);
            widths.push(2 * e.radius * widen * env * (0.95 + 0.1 * R()));
        }
        mesh.ribbon(pts, sides, widths, normals, i => {
            const t = i / (m - 1);
            const color = e.tipColor ? v3.lerp(e.color, e.tipColor, t * t * 0.7) : e.color;
            // (Translucency over 0.375 marks a brush for the shader's needles: forestShading treeNeedleFace.)
            return { kind: KIND.needle, color: color.map(x => x * (0.9 + 0.2 * R())), ao: e.ao * (0.75 + 0.25 * t), sway: e.sway,
                phase: e.phase, flutter: 0.25, thick: 0.45 };
        }, 0, true, 1.1, 0.7);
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
        else if (e.type === 'brush') meshBrush(mesh, e, lod);
        else meshSpray(mesh, e, lod, e.frond ? KIND.frond : KIND.needle);
    }
}

/**
 * Build one archetype: { key, variant, lods: [packed mesh x3], height, crownRadius, crownBase, radius (bounding) }.
 */
export function buildArchetype(key, variant = 0) {
    const species = SPECIES[key];
    if (!species) throw new Error(`Unknown species ${key}`);
    const sk = growSkeleton(species, hashString(`${key}/${variant}`), FORMS[variant] ?? 'mature', { variant, grown: FOREST_GROWN[key] ?? null });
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
