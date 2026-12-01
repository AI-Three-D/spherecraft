// Procedural tree skeletons by species family: branches (polylines with radii) and foliage elements (leaf clusters,
// needle sprays, pine brushes). LOD meshing (treeGenerator.js) reads a skeleton and never draws random numbers of its own
// except from each element's seed, so every LOD of an archetype is the same tree.
import { makeRandom, perpendicular, rotate, v3 } from './treeMesh.js';

const UP = [0, 1, 0];
const smooth = t => t * t * (3 - 2 * t);
const clamp01 = x => Math.max(0, Math.min(1, x));

/** Crown envelope radius factor at relative crown height t (0 base .. 1 top). */
const ENVELOPES = {
    cone: t => Math.pow(Math.max(0, 1 - t), 0.92),
    ovoid: t => Math.pow(Math.sin(Math.PI * (0.12 + 0.88 * clamp01(t))), 0.75),
    dome: t => Math.sqrt(Math.max(0, 1 - ((t - 0.42) / 0.66) ** 2)),
    pine: t => Math.sqrt(Math.max(0, 1 - ((t - 0.38) / 0.7) ** 2)),
    pineOld: t => Math.pow(clamp01(1 - ((t - 0.45) / 0.62) ** 4), 0.5),
    umbrella: t => Math.pow(clamp01(t / 0.78), 0.55) * Math.sqrt(Math.max(0, 1 - Math.max(0, (t - 0.78) / 0.24) ** 2)),
};

/** A bending curve from p along d: each step bends toward `pull` (a direction) by `bend` and wobbles by `noise`. */
function curve(random, p, d, length, segments, { pull = UP, bend = 0, noise = 0, droop = 0, tipUp = 0 }) {
    const points = [p];
    let dir = v3.norm(d), at = p;
    const step = length / segments;
    for (let i = 0; i < segments; i++) {
        const s = (i + 0.5) / segments;
        let target = pull;
        if (droop) dir = v3.norm(v3.add(dir, [0, -droop * step, 0]));
        if (tipUp && s > 0.6) dir = v3.norm(v3.add(dir, [0, tipUp * step * (s - 0.6) / 0.4, 0]));
        if (bend) dir = v3.norm(v3.mad(dir, v3.norm(target), bend * step));
        if (noise) dir = v3.norm(v3.add(dir, [random.signed() * noise * step, random.signed() * noise * step * 0.6, random.signed() * noise * step]));
        at = v3.mad(at, dir, step);
        points.push(at);
    }
    return points;
}
function lengths(points) {
    const out = [0];
    for (let i = 1; i < points.length; i++) out.push(out[i - 1] + v3.len(v3.sub(points[i], points[i - 1])));
    return out;
}
/**
 * Cut a branch where it leaves the crown's envelope (a little slack), keeping at least a short first segment.
 * Returns the kept points.
 */
function clipToEnvelope(points, crown, env, slack = 1.06) {
    const inside = p => {
        if (p[1] > crown.top + 0.3) return false;
        const t = clamp01((p[1] - crown.base) / Math.max(0.1, crown.top - crown.base));
        const allowed = crown.radius * Math.max(p[1] < crown.base ? 0.35 : 0, env(t)) * slack + 0.25;
        return Math.hypot(p[0], p[2]) <= allowed;
    };
    const out = [points[0]];
    for (let i = 1; i < points.length; i++) {
        if (inside(points[i])) { out.push(points[i]); continue; }
        // Bisect the crossing.
        let a = points[i - 1], b = points[i];
        for (let k = 0; k < 6; k++) { const m = v3.lerp(a, b, 0.5); if (inside(m)) a = m; else b = m; }
        if (v3.len(v3.sub(a, out[out.length - 1])) > 0.05) out.push(a);
        break;
    }
    if (out.length < 2) out.push(v3.lerp(points[0], points[1], 0.3));
    return out;
}

/** Point, tangent and radius at arc fraction s of a branch. */
function along(branch, s) {
    const L = branch.lengths, total = L[L.length - 1] || 1, want = s * total;
    let i = 1;
    while (i < L.length - 1 && L[i] < want) i++;
    const t = clamp01((want - L[i - 1]) / Math.max(L[i] - L[i - 1], 1e-6));
    return {
        p: v3.lerp(branch.points[i - 1], branch.points[i], t),
        t: v3.norm(v3.sub(branch.points[i], branch.points[i - 1])),
        r: branch.radii[i - 1] + (branch.radii[i] - branch.radii[i - 1]) * t,
    };
}

class Skeleton {
    constructor(species, seed) {
        this.species = species;
        this.random = makeRandom(seed);
        this.branches = [];
        this.foliage = [];
    }
    branch(points, radii, level, { phase = this.random(), sway = null, parent = -1, style = this.species.barkStyle } = {}) {
        const b = { points, radii, level, phase, parent, style, lengths: lengths(points), sway: sway ?? points.map(() => 0) };
        this.branches.push(b);
        return b;
    }
}

/** The crown's outward direction at p, for bent normals: from the axis toward the envelope, lifted a little. */
function outward(p, crown) {
    const dx = p[0] / crown.radius, dy = (p[1] - crown.mid) / crown.halfHeight, dz = p[2] / crown.radius;
    return v3.norm([dx, dy * 0.8 + 0.25, dz]);
}

// ---------------------------------------------------------------------------- broadleaf: space colonization

function valueNoise3(seed) {
    const h = (x, y, z) => {
        let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1274126177) + Math.imul(seed, 2246822519);
        n = Math.imul(n ^ (n >>> 13), 1274126177);
        return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
    };
    return (x, y, z) => {
        const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
        const fx = smooth(x - xi), fy = smooth(y - yi), fz = smooth(z - zi);
        const l = (a, b, t) => a + (b - a) * t;
        return l(l(l(h(xi, yi, zi), h(xi + 1, yi, zi), fx), l(h(xi, yi + 1, zi), h(xi + 1, yi + 1, zi), fx), fy),
            l(l(h(xi, yi, zi + 1), h(xi + 1, yi, zi + 1), fx), l(h(xi, yi + 1, zi + 1), h(xi + 1, yi + 1, zi + 1), fx), fy), fz);
    };
}

/**
 * Runions et al. 2007: attraction points fill the crown's envelope (more at its shell, fewer in noise-carved gaps so
 * the crown is lumpy), branches grow toward the points near them and kill those they reach. Radii by the pipe model;
 * leaf clusters on the outer twigs. Gives crowns filled to their shape with natural forks.
 */
function growColonized(sk, P) {
    const R = sk.random, H = P.height, base = H * P.crownBase, CR = P.crownRadius;
    const crown = { radius: CR, mid: (base + H) / 2, halfHeight: (H - base) / 2, base, top: H };
    const env = ENVELOPES[P.envelope];
    const D = P.segment, di = D * P.influence, dk = D * 2.1;
    const noise = valueNoise3((R() * 1e6) | 0);
    // Attraction points.
    const attractors = [];
    const want = P.attractors;
    for (let tries = 0; attractors.length < want && tries < want * 40; tries++) {
        const t = R(), y = base + t * (H - base), allowed = CR * env(t);
        if (allowed < 0.15) continue;
        const rr = allowed * Math.sqrt(R()), a = R() * 6.283;
        const p = [Math.cos(a) * rr, y, Math.sin(a) * rr];
        const shell = rr / allowed;
        let accept = 1 - P.shellWeight * (1 - shell * shell);
        accept *= smoothstep(P.clump[0], P.clump[1], noise(p[0] / P.clumpScale, p[1] / P.clumpScale, p[2] / P.clumpScale));
        if (R() < accept) attractors.push(p);
    }
    // The stem: a node chain from below the ground into the crown.
    const nodes = [];
    const stemTop = base + (H - base) * P.stemInCrown;
    // One stem, or several from the root (a shrub: hazel), each leaning out; each its own root chain.
    const stems = Math.max(1, P.stems ?? 1);
    const roots = [];
    for (let k = 0; k < stems; k++) {
        const az = k / stems * 6.283 + R.signed() * 0.5;
        const out = stems > 1 ? (P.stemSpread ?? 0.25) * (0.6 + 0.6 * R()) : 0;
        const lean = [R.signed() * P.lean + Math.cos(az) * out, 1, R.signed() * P.lean + Math.sin(az) * out];
        const top = stemTop * (stems > 1 ? 0.75 + 0.35 * R() : 1);
        const foot = stems > 1 ? [Math.cos(az) * 0.08, -0.6, Math.sin(az) * 0.08] : [0, -0.6, 0];
        const stemPts = curve(R, foot, lean, top + 0.6, Math.max(4, Math.round((top + 0.6) / D)), { bend: 0.06, noise: P.trunkNoise });
        const first = nodes.length;
        stemPts.forEach((p, i) => nodes.push({ p, parent: i === 0 ? -1 : first + i - 1, children: [], grow: p[1] > base - 1.5, depth: 0 }));
        for (let i = first + 1; i < nodes.length; i++) nodes[i - 1].children.push(i);
        roots.push(first);
    }
    // Spatial hash of attractors, to update their nearest node when nodes are added.
    const cellA = di, key = (x, y, z) => `${x},${y},${z}`;
    const agrid = new Map();
    attractors.forEach((p, i) => {
        const k = key(Math.floor(p[0] / cellA), Math.floor(p[1] / cellA), Math.floor(p[2] / cellA));
        if (!agrid.has(k)) agrid.set(k, []);
        agrid.get(k).push(i);
    });
    const nearest = new Int32Array(attractors.length).fill(-1), nearestD = new Float32Array(attractors.length).fill(Infinity);
    const alive = new Uint8Array(attractors.length).fill(1);
    let aliveCount = attractors.length;
    const offer = ni => {
        const p = nodes[ni].p;
        if (!nodes[ni].grow) return;
        const cx = Math.floor(p[0] / cellA), cy = Math.floor(p[1] / cellA), cz = Math.floor(p[2] / cellA);
        for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const list = agrid.get(key(cx + dx, cy + dy, cz + dz));
            if (!list) continue;
            for (const ai of list) {
                if (!alive[ai]) continue;
                const a = attractors[ai];
                const d = Math.hypot(a[0] - p[0], a[1] - p[1], a[2] - p[2]);
                if (d < dk) { alive[ai] = 0; aliveCount--; continue; }
                if (d < di && d < nearestD[ai]) { nearestD[ai] = d; nearest[ai] = ni; }
            }
        }
    };
    nodes.forEach((_, i) => offer(i));
    const tropism = [0, P.tropism, 0];
    for (let iter = 0; iter < 400 && aliveCount > 0; iter++) {
        const acc = new Map();
        for (let ai = 0; ai < attractors.length; ai++) {
            if (!alive[ai] || nearest[ai] < 0) continue;
            const n = nodes[nearest[ai]], a = attractors[ai];
            const d = v3.norm(v3.sub(a, n.p));
            const s = acc.get(nearest[ai]) ?? [0, 0, 0];
            acc.set(nearest[ai], v3.add(s, d));
        }
        if (!acc.size) break;
        const added = [];
        for (const [ni, sum] of acc) {
            const n = nodes[ni];
            let dir = v3.norm(v3.add(v3.norm(sum), tropism));
            dir = v3.norm(v3.add(dir, [R.signed() * P.jitter, R.signed() * P.jitter * 0.5, R.signed() * P.jitter]));
            const p = v3.mad(n.p, dir, D);
            // A node grows at most two children: keeps the branching plausible.
            if (n.children.length >= 2 && n.children.some(c => v3.dot(v3.norm(v3.sub(nodes[c].p, n.p)), dir) > 0.9)) continue;
            const child = nodes.length;
            nodes.push({ p, parent: ni, children: [], grow: true, depth: n.depth + (n.children.length ? 1 : 0) });
            n.children.push(child);
            added.push(child);
        }
        if (!added.length) break;
        // Re-offer to attractors whose nearest node moved (any whose nearest grew: cheap reset by distance check).
        for (const ni of added) offer(ni);
    }
    // Pipe model radii from the tips down.
    const radius = new Float32Array(nodes.length), tips = new Int32Array(nodes.length);
    const order = [...nodes.keys()].sort((a, b) => b - a); // children after parents in creation order
    for (const i of order) {
        const n = nodes[i];
        if (!n.children.length) { radius[i] = P.tipRadius; tips[i] = 1; continue; }
        let s = 0; for (const c of n.children) { s += Math.pow(radius[c], 2.45); tips[i] += tips[c]; }
        radius[i] = Math.pow(s, 1 / 2.45);
    }
    const scale = P.trunkRadius / Math.max(...roots.map(r => radius[r]), 1e-3);
    for (let i = 0; i < nodes.length; i++) radius[i] = Math.max(P.tipRadius, radius[i] * Math.min(scale, 4));
    // Chains into branches: each node continues along its heaviest child; the others start new branches.
    const level = new Int32Array(nodes.length);
    const phaseOf = new Float32Array(nodes.length);
    const swayOf = new Float32Array(nodes.length);
    const stack = roots.map(r => [r, 0, 0]);
    const crownEntry = base;
    while (stack.length) {
        const [start, lvl, phase] = stack.pop();
        const chain = [start];
        let cur = start;
        while (nodes[cur].children.length) {
            const kids = nodes[cur].children.slice().sort((a, b) => tips[b] - tips[a]);
            for (const k of kids.slice(1)) stack.push([k, lvl + 1, lvl === 0 ? R() : phase]);
            cur = kids[0];
            chain.push(cur);
        }
        const parent = nodes[start].parent;
        const pts = (parent >= 0 ? [nodes[parent].p] : []).concat(chain.map(i => nodes[i].p));
        const radii = (parent >= 0 ? [Math.min(radius[parent], radius[start] * 1.15)] : []).concat(chain.map(i => radius[i]));
        for (const i of chain) {
            level[i] = lvl; phaseOf[i] = phase;
            const p = nodes[i].p;
            swayOf[i] = lvl === 0 ? 0 : clamp01(0.25 + 0.75 * Math.hypot(p[0], p[2]) / Math.max(CR, 1) + 0.15 * lvl);
        }
        if (pts.length < 2) continue;
        // Long thin chains: keep every other point (fewer rings).
        const keep = pts.map((_, j) => lvl < 2 || j % 2 === 0 || j === pts.length - 1);
        const P2 = pts.filter((_, j) => keep[j]), R2 = radii.filter((_, j) => keep[j]);
        const sway = P2.map(p => lvl === 0 ? 0 : clamp01(0.25 + 0.75 * Math.hypot(p[0], p[2]) / Math.max(CR, 1)));
        const b = sk.branch(P2, R2, Math.min(lvl, 3), { phase, sway });
        if (lvl === 0) { b.flare = P.flare; b.buttress = P.buttress ?? null; }
    }
    // Leaf clusters on the outer twigs: every tip, and nodes carrying few tips.
    for (let i = 0; i < nodes.length; i++) {
        if (tips[i] > P.leafyBelow || nodes[i].p[1] < base - 0.5) continue;
        if (tips[i] > 1 && R() > P.innerLeafChance) continue;
        const cp = nodes[i].p;
        const parentP = nodes[nodes[i].parent]?.p ?? cp;
        const o = v3.norm(v3.add(outward(cp, crown), v3.mul(v3.norm(v3.sub(cp, parentP)), 0.4)));
        sk.foliage.push({
            type: 'cluster', c: cp, r: P.clusterRadius * (0.8 + 0.4 * R()), out: o,
            n: Math.round(P.leavesPerCluster * (0.75 + 0.5 * R())), leafL: P.leafLength, leafW: P.leafWidth, leafShape: P.leafShape ?? 'round',
            fold: P.leafFold, flat: P.flatSprays, color: tint(P.leafColor, P.leafVariation, R), seed: (R() * 4294967296) >>> 0,
            phase: phaseOf[i], sway: Math.max(0.5, swayOf[i]), up: P.leafUp,
        });
    }
    sk.crownEntry = crownEntry;
    return crown;
}

function smoothstep(a, b, x) { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); }

// --------------------------------------------------------------------------------------------- broadleaf family

function growBroadleaf(sk, P) {
    const R = sk.random, H = P.height, crownBase = H * P.crownBase, CR = P.crownRadius;
    const crown = { radius: CR, mid: (crownBase + H) / 2, halfHeight: (H - crownBase) / 2, base: crownBase, top: H };
    // Trunk: a slightly leaning, wobbling bole up to the fork (or the top for an excurrent tree).
    const trunkTop = P.forkAt ? H * P.forkAt : H * 0.96;
    const lean = [R.signed() * P.lean, 1, R.signed() * P.lean];
    const trunkPts = curve(R, [0, -0.6, 0], lean, trunkTop + 0.6, Math.max(8, Math.round(trunkTop / 1.2)), { pull: UP, bend: 0.06, noise: P.trunkNoise });
    const trunkL = lengths(trunkPts), trunkTotal = trunkL[trunkL.length - 1];
    const r0 = P.trunkRadius;
    const trunkRadii = trunkL.map(l => {
        const s = l / trunkTotal;
        return r0 * (P.forkAt ? 1 - 0.35 * s : Math.max(0.06, 1 - 0.94 * Math.pow(s, 0.85)));
    });
    const trunk = sk.branch(trunkPts, trunkRadii, 0, { phase: 0 });
    trunk.flare = P.flare;
    trunk.buttress = P.buttress ?? null;
    const leaders = [];
    if (P.forkAt) {
        // Co-dominant leaders from the fork, rising and spreading toward the crown's upper half.
        const n = P.forks;
        const top = trunkPts[trunkPts.length - 1];
        const rTop = trunkRadii[trunkRadii.length - 1];
        const base = R() * Math.PI * 2;
        for (let i = 0; i < n; i++) {
            const az = base + (i / n) * Math.PI * 2 + R.signed() * 0.4;
            const spread = P.forkSpread * (0.8 + 0.4 * R());
            const dir = v3.norm([Math.cos(az) * Math.sin(spread), Math.cos(spread), Math.sin(az) * Math.sin(spread)]);
            const len = (H - top[1]) * (0.95 + 0.15 * R()) / Math.max(0.45, dir[1]);
            const pts = clipToEnvelope(curve(R, top, dir, len, 8, { pull: UP, bend: 0.12, noise: P.branchNoise }), crown, ENVELOPES[P.envelope], 0.8);
            const radii = pts.map((_, j) => rTop * 0.72 * Math.max(0.05, 1 - j / (pts.length - 1) * 0.95));
            leaders.push(sk.branch(pts, radii, 1, { parent: 0 }));
        }
    } else leaders.push(trunk);

    // Scaffold limbs along the trunk/leaders inside the crown, phyllotactic, reaching to the envelope.
    const env = ENVELOPES[P.envelope];
    const limbs = [];
    for (const leader of leaders) {
        const isTrunk = leader === trunk;
        const count = Math.round((isTrunk ? P.limbs : P.limbs / leaders.length * 0.8) * (0.85 + 0.3 * R()));
        let az = R() * Math.PI * 2;
        for (let i = 0; i < count; i++) {
            const s0 = isTrunk ? (crownBase + 0.3) / (trunkTotal - 0.6) : 0.15;
            const s = Math.min(0.97, s0 + (1 - s0) * ((i + R() * 0.8) / count));
            const at = along(leader, s);
            const t = clamp01((at.p[1] - crownBase) / (H - crownBase));
            az += 2.39996 + R.signed() * 0.35;
            const tilt = P.limbAngle[0] + (P.limbAngle[1] - P.limbAngle[0]) * t + R.signed() * 0.12; // from vertical
            const radial = [Math.cos(az), 0, Math.sin(az)];
            const dir = v3.norm(v3.add(v3.mul(radial, Math.sin(tilt)), [0, Math.cos(tilt), 0]));
            const reach = CR * env(t) * (0.75 + 0.35 * R()) + 0.4;
            const len = Math.max(0.8, reach / Math.max(0.35, Math.sin(tilt)) * P.limbLength);
            const pts = clipToEnvelope(curve(R, at.p, dir, len, 7, { pull: UP, bend: P.limbBend, noise: P.branchNoise, droop: P.limbDroop }), crown, env, 0.92);
            const rStart = Math.min(at.r * 0.78, P.trunkRadius * P.limbRadius * Math.pow(len / CR, 0.8));
            const radii = pts.map((_, j) => rStart * Math.max(0.08, 1 - (j / (pts.length - 1)) * 0.92));
            const sway = pts.map((_, j) => 0.35 * j / (pts.length - 1));
            limbs.push(sk.branch(pts, radii, 1 + (isTrunk ? 0 : 1), { parent: sk.branches.indexOf(leader), sway }));
        }
    }
    // Secondary branches and twigs; leaf clusters on the outer twigs.
    for (const limb of limbs) {
        const L = limb.lengths[limb.lengths.length - 1];
        const count = Math.max(2, Math.round(L * P.branchDensity));
        for (let i = 0; i < count; i++) {
            const s = 0.25 + 0.72 * (i + R()) / count;
            const at = along(limb, s);
            const side = v3.norm(v3.cross(at.t, perpendicular(at.t)));
            const roll = R() * Math.PI * 2;
            const off = rotate(side, at.t, roll);
            const dir = v3.norm(v3.add(v3.mad(v3.mul(at.t, 0.6), off, Math.sin(P.branchAngle)), [0, P.branchRise, 0]));
            const len = Math.max(0.4, (L * (1 - s) * 0.7 + 0.6) * P.branchLength * (0.7 + 0.5 * R()));
            const pts = clipToEnvelope(curve(R, at.p, dir, len, 4, { pull: UP, bend: P.branchBend, noise: P.branchNoise * 1.3, droop: P.branchDroop }), crown, env, 1.0);
            const rs = Math.max(0.012, at.r * 0.55);
            const radii = pts.map((_, j) => rs * Math.max(0.15, 1 - j / (pts.length - 1) * 0.85));
            const sway = pts.map((_, j) => 0.35 + 0.65 * (s * 0.4 + 0.6 * j / (pts.length - 1)));
            const b = sk.branch(pts, radii, 3, { parent: sk.branches.indexOf(limb), phase: limb.phase + R() * 0.2, sway });
            // Twigs: short sprays carrying the leaf clusters.
            const twigs = Math.max(1, Math.round(len * P.twigDensity));
            for (let k = 0; k < twigs; k++) {
                const ts = 0.35 + 0.65 * (k + R()) / twigs;
                const ta = along(b, ts);
                const tdir = v3.norm(v3.add(v3.mad(ta.t, rotate(perpendicular(ta.t), ta.t, R() * 6.283), 0.9), [0, P.twigRise - P.twigDroop, 0]));
                const tlen = P.twigLength * (0.7 + 0.6 * R());
                const tpts = clipToEnvelope(curve(R, ta.p, tdir, tlen, P.twigDroop > 0.2 ? 4 : 2, { droop: P.twigDroop * 1.5 }), crown, env, 1.08);
                const twig = sk.branch(tpts, tpts.map((_, j) => 0.012 * (1 - j / tpts.length * 0.7)), 4,
                    { phase: b.phase + R() * 0.3, sway: tpts.map(() => 0.85) });
                // Clusters along the twig (pendulous twigs carry several).
                const per = P.twigDroop > 0.2 ? 2 : 1 + (R() < 0.5 ? 1 : 0);
                for (let c = 0; c < per; c++) {
                    const cs = per === 1 ? 1 : 0.35 + 0.65 * c / (per - 1);
                    const cp = along(twig, cs).p;
                    const o = outward(cp, crown);
                    // Only near the envelope: an inner cluster sees almost no light and is cut (crowns are hollow shells).
                    const depth = 1 - Math.min(1, Math.hypot(cp[0], cp[2]) / Math.max(0.5, CR * env(clamp01((cp[1] - crownBase) / (H - crownBase)))));
                    if (depth > P.shellDepth && R() < 0.75) continue;
                    sk.foliage.push({
                        type: 'cluster', c: cp, r: P.clusterRadius * (0.8 + 0.4 * R()), out: o,
                        n: Math.round(P.leavesPerCluster * (0.8 + 0.4 * R())), leafL: P.leafLength, leafW: P.leafWidth, leafShape: P.leafShape ?? 'round',
                        fold: P.leafFold, flat: P.flatSprays, color: tint(P.leafColor, P.leafVariation, R), seed: (R() * 4294967296) >>> 0,
                        phase: twig.phase, sway: 0.9, up: P.leafUp,
                    });
                }
            }
        }
    }
    return crown;
}

// ------------------------------------------------------------------------------------------------- spruce/fir

function growSpruce(sk, P) {
    const R = sk.random, H = P.height, crownBase = H * P.crownBase, CR = P.crownRadius;
    const crown = { radius: CR, mid: (crownBase + H) / 2, halfHeight: (H - crownBase) / 2, base: crownBase, top: H };
    const trunkPts = curve(R, [0, -0.6, 0], [R.signed() * 0.01, 1, R.signed() * 0.01], H + 0.6, Math.round(H / 1.1), { noise: 0.004 });
    const trunkL = lengths(trunkPts), total = trunkL[trunkL.length - 1];
    const trunk = sk.branch(trunkPts, trunkL.map(l => P.trunkRadius * Math.max(0.03, Math.pow(1 - l / total, 1.1))), 0, { phase: 0 });
    trunk.flare = P.flare;
    // Dead stubs below the living crown.
    for (let y = 1.6; y < crownBase - 0.2; y += 0.35 + R() * 0.3) {
        const az = R() * 6.283, dir = v3.norm([Math.cos(az), -0.15 + R() * 0.2, Math.sin(az)]);
        const at = along(trunk, (y + 0.6) / total);
        const len = 0.25 + R() * 0.7 * (y / crownBase);
        const pts = curve(R, at.p, dir, len, 2, { noise: 0.3 });
        sk.branch(pts, [0.025, 0.012, 0.004], 2, { style: 5 });
    }
    // Whorls.
    let whorl = 0;
    for (let y = crownBase; y < H - 0.25; y += P.whorlSpacing * (0.8 + 0.4 * R()), whorl++) {
        const t = clamp01((y - crownBase) / (H - crownBase));
        const count = P.perWhorl + (R() < 0.5 ? 1 : 0);
        const base = R() * 6.283;
        for (let i = 0; i < count; i++) {
            const az = base + (i / count) * 6.283 + R.signed() * 0.3;
            const radial = [Math.cos(az), 0, Math.sin(az)];
            const elev = P.branchElevation[0] + (P.branchElevation[1] - P.branchElevation[0]) * t + R.signed() * 0.08;
            const dir = v3.norm(v3.add(radial, [0, Math.tan(elev), 0]));
            // Uneven: some branches lost or short, others long (a ragged outline with gaps, not a cone).
            if (R() < 0.14) continue;
            const len = Math.max(0.25, CR * ENVELOPES.cone(t) * (0.6 + 0.65 * R()) * (1 + 0.18 * Math.sin(whorl * 1.7)));
            const at = along(trunk, (y + 0.6) / total);
            const pts = curve(R, at.p, dir, len, 5, { droop: P.droop * (1 - t * 0.7), tipUp: P.tipUp, noise: 0.15 });
            const r = Math.min(at.r * 0.5, 0.012 + 0.018 * len);
            const sway = pts.map((_, j) => 0.5 * j / (pts.length - 1));
            const b = sk.branch(pts, pts.map((_, j) => r * Math.max(0.12, 1 - j / (pts.length - 1) * 0.88)), 2, { sway });
            const bi = sk.branches.length - 1;
            // Hanging branchlets as needle sprays, alternating sides; their density makes the spruce's dark mass.
            const n = Math.max(2, Math.round(len / P.sprayStep));
            const side0 = v3.norm(v3.cross(UP, dir));
            for (let k = 0; k < n; k++) {
                const s = 0.12 + 0.86 * (k + 0.5 * R()) / n;
                const a = along(b, s);
                const sideSign = k % 2 ? 1 : -1;
                const hang = P.hang[0] + (P.hang[1] - P.hang[0]) * (1 - t) + R.signed() * 0.15;
                const sdir = v3.norm(v3.add(v3.add(v3.mul(side0, sideSign * 0.75), v3.mul(a.t, 0.55)), [0, -Math.tan(hang), 0]));
                const slen = Math.max(0.15, (P.sprayLength * (1 - s * 0.6) * (0.7 + 0.5 * R())) * Math.min(1, len * 0.9));
                const spts = curve(R, a.p, sdir, slen, 3, { droop: 0.4, noise: 0.2 });
                const sp = spray(sk, spts, P.sprayWidth * (0.8 + 0.4 * R()), crown, P, bi, b.phase, 0.55 + 0.45 * s, R);
                sp.lodKeep = R();
            }
            // Foliage along the branch itself (the top surface of the spray plate).
            const mainPts = b.points.slice(1);
            const sp = spray(sk, mainPts, P.sprayWidth * 1.3, crown, P, bi, b.phase, 0.5, R);
            sp.lodKeep = 0;
            sp.main = true;
        }
    }
    // Leader tip.
    const tip = curve(R, [trunkPts[trunkPts.length - 1][0], H - 0.3, trunkPts[trunkPts.length - 1][2]], UP, 0.6, 2, {});
    spray(sk, tip, P.sprayWidth * 1.4, crown, P, 0, 0, 0.3, R).lodKeep = 0;
    return crown;
}

function spray(sk, points, width, crown, P, branch, phase, sway, R) {
    const o = outward(points[Math.floor(points.length / 2)], crown);
    const el = {
        type: 'spray', points, width, branch, phase, sway, out: o, fold: P.sprayFold,
        color: tint(P.leafColor, P.leafVariation, R), tipColor: P.tipColor, seed: (R() * 4294967296) >>> 0,
    };
    sk.foliage.push(el);
    return el;
}

// ------------------------------------------------------------------------------------------------------- pine

// Scots pine. Needles live on the last few years' shoots: each shoot is a bottle brush (a 'brush' element: needles
// radiating forward about its axis), and shoots fan out together at the ends of branches into pads, with the sky
// between pads. Young: a narrow cone of whorls down to near the ground. Mature: a high crown of upturned branches,
// a clear orange upper trunk. Old: a flat, spreading crown of a few heavy, crooked limbs over a leaning, plated trunk.
const PINE_ORANGE = [0.32, 0.15, 0.07];

/** A trunk of n points up to height H: lean, a bow (sweep) and a gentle S, a little wander. */
function pineTrunk(R, H, { lean, sweep, wander }) {
    const leanDir = v3.norm([R.signed(), 0, R.signed()]), sweepDir = v3.norm([R.signed(), 0, R.signed()]);
    const leanA = lean * (0.3 + 0.7 * R()), bow = H * sweep * (0.4 + R()), sBend = H * sweep * 0.4 * R.signed(), peak = 0.3 + 0.4 * R();
    const segs = Math.max(10, Math.round(H / 0.9));
    const pts = [];
    let wx = 0, wz = 0;
    for (let i = 0; i <= segs; i++) {
        const s = i / segs, y = -0.6 + (H + 0.6) * s;
        wx += R.signed() * wander; wz += R.signed() * wander;
        const b = Math.sin(Math.PI * Math.min(1, s / peak * 0.5 + Math.max(0, s - peak) / (1 - peak) * 0.5));
        const off = [leanDir[0] * leanA * y + sweepDir[0] * bow * b + sweepDir[2] * sBend * Math.sin(2 * Math.PI * s) + wx * s,
            0, leanDir[2] * leanA * y + sweepDir[2] * bow * b - sweepDir[0] * sBend * Math.sin(2 * Math.PI * s) + wz * s];
        pts.push([off[0], y, off[2]]);
    }
    return pts;
}

/** Surface roots: a few short tubes from the trunk's foot, out and down into the ground. */
function addRoots(sk, R, r0, count, reach) {
    const base = R() * 6.283;
    for (let i = 0; i < count; i++) {
        const az = base + (i / count) * 6.283 + R.signed() * 0.4;
        const out = [Math.cos(az), 0, Math.sin(az)];
        const start = [out[0] * r0 * 0.6, 0.25 + R() * 0.15, out[2] * r0 * 0.6];
        const len = reach * (0.6 + 0.6 * R());
        const pts = curve(R, start, v3.norm([out[0], -0.28 - 0.15 * R(), out[2]]), len, 4, { noise: 0.5, droop: 0.15 });
        const rr = r0 * (0.32 + 0.12 * R());
        sk.branch(pts, pts.map((_, j) => rr * Math.max(0.15, 1 - j / (pts.length - 1) * 0.85)), 1, { sway: pts.map(() => 0) });
    }
}

/** A brush: needles about a shoot (points, ends at its tip), radius the needles' reach (m). */
function brush(sk, points, radius, crown, P, phase, sway, R, light) {
    const mid = points[Math.floor(points.length / 2)];
    const young = R() < 0.65;
    const e = {
        type: 'brush', points, radius, out: outward(mid, crown), phase, sway,
        color: tint(light ? P.leafColor : P.leafColor.map(x => x * 0.85), P.leafVariation, R),
        tipColor: young ? P.tipColor : null, seed: (R() * 4294967296) >>> 0, lodKeep: R(),
    };
    sk.foliage.push(e);
    return e;
}

/**
 * A pad: shoots fanning out from `at` along `dir` (mostly outward and up), each a brush on a thin twig, in a flattened
 * clump about `size` metres across. Returns nothing; adds branches (level 3) and brushes.
 */
function pad(sk, at, dir, size, crown, P, phase, R, { shoots = 0, up = 0.55, brushR = 0.075 } = {}) {
    const n = shoots || Math.max(6, Math.round(7 + size * 11 * (0.7 + 0.6 * R())));
    const flatDir = v3.norm([dir[0], 0, dir[2]]);
    const side = v3.norm(v3.cross(UP, flatDir.some(Math.abs) ? flatDir : [1, 0, 0]));
    // The branch's end splits into a few arms spreading out and up; shoots sit along the arms, out from the clump's
    // middle and turned up toward their tips, filling a flattened ball.
    const middle = v3.add(v3.mad(at, flatDir, size * 0.2), [0, size * 0.12, 0]);
    const armCount = 3 + Math.floor(R() * 2);
    const arms = [];
    for (let i = 0; i < armCount; i++) {
        const a = (i / armCount) * 6.283 + R.signed() * 0.6;
        const d = v3.norm(v3.add(v3.add(v3.mul(flatDir, 0.7 + 0.6 * Math.cos(a)), v3.mul(side, Math.sin(a) * 1.1)), [0, 0.35 + 0.3 * R(), 0]));
        const pts = curve(R, at, d, size * (0.35 + 0.2 * R()), 3, { pull: UP, bend: 0.5, noise: 0.5 });
        arms.push(sk.branch(pts, [0.018, 0.013, 0.009, 0.006].slice(0, pts.length), 3, { phase: phase + R() * 0.1, sway: pts.map(() => 0.7), style: 6 }));
    }
    for (let k = 0; k < n; k++) {
        const arm = arms[k % armCount];
        const on = along(arm, 0.25 + 0.75 * R());
        const base = v3.add(on.p, [R.signed() * 0.04, R.signed() * 0.04, R.signed() * 0.04]);
        const away = v3.norm(v3.add(v3.sub(base, middle), v3.mul(on.t, size * 0.15)));
        const outDir = v3.norm(v3.add(v3.mul(away, 0.9), [0, up + 0.3 * R.signed(), 0]));
        const len = 0.28 + 0.24 * R();
        const pts = curve(R, base, outDir, len, 3, { pull: UP, bend: 0.8, noise: 0.4 });
        const off = v3.sub(base, middle);
        const e = brush(sk, pts, brushR * (0.85 + 0.3 * R()), crown, P, phase + R() * 0.1, 0.85, R, off[1] > -size * 0.05);
        // Shaded as part of its clump (lit on top, dark beneath) within the crown.
        e.out = v3.norm(v3.add(v3.mul(e.out, 0.5), v3.mul(v3.norm(v3.add(off, [0, size * 0.12, 0])), 0.6)));
    }
}

function growPine(sk, P, form = 'mature') {
    const R = sk.random, H = P.height, CR = P.crownRadius;
    const young = form === 'young', old = form === 'old';
    const crownBase = H * P.crownBase;
    const env = young ? ENVELOPES.cone : old ? ENVELOPES.pineOld : ENVELOPES.pine;
    const crown = { radius: CR, mid: (crownBase + H) / 2, halfHeight: (H - crownBase) / 2, base: crownBase, top: H };
    // An old pine's stem gives out at about four fifths of its height into a few leaders.
    const stemTop = old ? H * (0.78 + 0.06 * R()) : H;
    const trunkPts = pineTrunk(R, stemTop, young ? { lean: 0.03, sweep: 0.006, wander: 0.004 }
        : old ? { lean: 0.09, sweep: 0.03, wander: 0.012 } : { lean: 0.045, sweep: 0.014, wander: 0.006 });
    const trunkL = lengths(trunkPts), total = trunkL[trunkL.length - 1];
    const taper = young ? 1.0 : old ? 0.62 : 0.78;
    const trunk = sk.branch(trunkPts, trunkL.map(l => P.trunkRadius * Math.max(0.04, Math.pow(1 - l / total, taper))), 0, { phase: 0 });
    trunk.flare = P.flare;
    // Root lobes at the foot, and surface roots (old trees show the most).
    trunk.buttress = { count: 5 + Math.floor(R() * 3), height: young ? 0.25 : 0.6, strength: young ? 0.25 : old ? 0.6 : 0.42 };
    if (!young) addRoots(sk, R, P.trunkRadius, old ? 6 + Math.floor(R() * 3) : 3 + Math.floor(R() * 3), old ? 2.2 : 1.3);
    // The plated lower bark turns to the thin orange bark: low on a young tree, high on an old one.
    trunk.upperStyle = { from: young ? H * 0.08 : old ? crownBase * (0.8 + 0.15 * R()) : crownBase * (0.6 + 0.2 * R()), style: 6, color: PINE_ORANGE };
    // Self-pruned: dead stubs on the bare trunk (more on old trees), a few longer dead branches.
    for (let y = young ? 0.3 : 2.0 + R() * 2; y < crownBase - 0.3; y += (young ? 0.35 : 0.7) + R() * (young ? 0.4 : 1.4)) {
        const az = R() * 6.283, at = along(trunk, (y + 0.6) / total);
        const long = R() < (young ? 0.6 : 0.15);
        const len = long ? 0.4 + R() * (young ? 0.8 : 0.9) : 0.12 + R() * 0.3;
        const pts = curve(R, at.p, v3.norm([Math.cos(az), young ? -0.05 : 0.05, Math.sin(az)]), len, long ? 4 : 2, { noise: 1.6, droop: 0.3 });
        sk.branch(pts, pts.map((_, j) => Math.min(at.r * 0.35, long ? 0.035 : 0.03) * Math.max(0.2, 1 - j / (pts.length - 1) * 0.8)), 2, { style: 5 });
    }
    if (young) {
        // Whorls a year apart, branches up and out, needles along their outer parts and on side shoots.
        let y = crownBase;
        while (y < H - 0.35) {
            const t = clamp01((y - crownBase) / (H - crownBase));
            const count = 4 + Math.floor(R() * 2), base = R() * 6.283;
            const at = along(trunk, (y + 0.6) / total);
            for (let i = 0; i < count; i++) {
                const az = base + (i / count) * 6.283 + R.signed() * 0.35;
                const elev = 0.35 + 0.35 * t + R.signed() * 0.12;
                const dir = v3.norm([Math.cos(az), Math.tan(elev), Math.sin(az)]);
                const len = Math.max(0.3, CR * env(t) * (0.8 + 0.35 * R()) / Math.max(0.6, Math.cos(elev)));
                const pts = curve(R, at.p, dir, len, 4, { pull: UP, bend: 0.25, noise: 0.35 });
                const r = Math.min(at.r * 0.45, 0.008 + 0.012 * len);
                const b = sk.branch(pts, pts.map((_, j) => r * Math.max(0.2, 1 - j / (pts.length - 1) * 0.8)), 2,
                    { sway: pts.map((_, j) => 0.5 * j / (pts.length - 1)), style: 6 });
                // The branch's own last shoots, and side shoots along its outer part.
                const tipStart = along(b, 0.35).p;
                brush(sk, [tipStart, along(b, 0.68).p, pts[pts.length - 1]], 0.075, crown, P, b.phase, 0.7, R, true);
                const sides = 2 + Math.floor(len * 3 * R());
                for (let k = 0; k < sides; k++) {
                    const a = along(b, 0.35 + 0.5 * R());
                    const sdir = v3.norm(v3.add(v3.add(a.t, v3.mul(v3.norm(v3.cross(a.t, UP)), (k % 2 ? 1 : -1) * 0.9)), [0, 0.3, 0]));
                    const sp = curve(R, a.p, sdir, 0.25 + 0.3 * R(), 2, { pull: UP, bend: 0.6, noise: 0.3 });
                    brush(sk, sp, 0.07, crown, P, b.phase, 0.8, R, true);
                }
            }
            y += 0.38 + R() * 0.3 + t * 0.15;
        }
        // The leader.
        const tip = trunkPts[trunkPts.length - 1];
        brush(sk, [[tip[0], H - 0.6, tip[2]], [tip[0], H - 0.3, tip[2]], [tip[0], H + 0.05, tip[2]]], 0.07, crown, P, 0, 0.4, R, true);
        return crown;
    }
    if (old) {
        // Heavy limbs from the upper stem, out and up, crooked, and the stem's top split into leaders; each forks into
        // secondary limbs that end in wide pads (a flat, layered crown). A dead limb or two.
        const limbs = 6 + Math.floor(R() * 4), leaders = 2 + Math.floor(R() * 2);
        for (let i = 0; i < limbs + leaders; i++) {
            const leader = i >= limbs;
            const t = leader ? 1 : (i + 0.5 * R()) / limbs;
            const y = leader ? stemTop - 0.2 : crownBase + (stemTop - 0.4 - crownBase) * t;
            const at = along(trunk, Math.min(1, (y + 0.6) / total));
            const az = i * 2.39996 + R.signed() * 0.5;
            const elev = leader ? 0.75 + 0.35 * R() : 0.1 + 0.5 * t + R.signed() * 0.2;
            const dir = v3.norm([Math.cos(az), Math.tan(elev), Math.sin(az)]);
            const len = leader ? (H - stemTop) * (0.8 + 0.3 * R()) + CR * 0.25 : CR * (0.7 + 0.45 * R()) * (1 - 0.3 * t);
            const pts = curve(R, at.p, dir, len, 7, { pull: UP, bend: leader ? 0.05 : 0.18, noise: 0.55, droop: 0.04 });
            const r = Math.min(at.r * (leader ? 0.75 : 0.62), 0.06 + 0.07 * len);
            const dead = !leader && R() < 0.1;
            const b = sk.branch(pts, pts.map((_, j) => r * Math.max(0.12, 1 - j / (pts.length - 1) * 0.85)), 1,
                { sway: pts.map((_, j) => 0.3 * j / (pts.length - 1)), style: dead ? 5 : 6 });
            if (dead) continue;
            const forks = 3 + Math.floor(R() * 3);
            for (let f = 0; f < forks; f++) {
                const a = along(b, 0.4 + 0.55 * (f + R()) / forks);
                const fdir = v3.norm(v3.add(v3.add(a.t, v3.mul(rotate(perpendicular(a.t), a.t, R() * 6.283), 0.7)), [0, 0.35, 0]));
                const fl = Math.max(0.7, len * (0.22 + 0.25 * R()));
                const fp = curve(R, a.p, fdir, fl, 4, { pull: UP, bend: 0.35, noise: 0.5 });
                const fb = sk.branch(fp, fp.map((_, j) => Math.max(0.015, a.r * 0.7 * (1 - j / (fp.length - 1) * 0.7))), 2,
                    { sway: fp.map(() => 0.5), style: 6, phase: b.phase });
                pad(sk, fp[fp.length - 1], fdir, 1.1 + 0.9 * R(), crown, P, b.phase, R, { up: 0.45 });
                if (fl > 1.4) pad(sk, along(fb, 0.55).p, fdir, 0.8 + 0.5 * R(), crown, P, b.phase, R, { up: 0.5 });
            }
            pad(sk, pts[pts.length - 1], dir, 1.4 + 1.0 * R(), crown, P, b.phase, R, { up: 0.45 });
        }
        return crown;
    }
    // Mature: branches in whorls through a high crown, upturned toward their ends; pads at their ends and on the
    // outer half (inner, shaded parts bare).
    let y = crownBase;
    while (y < H - 0.5) {
        const t = clamp01((y - crownBase) / (H - crownBase));
        const count = 2 + Math.floor(R() * 3);
        const base = R() * 6.283;
        const at = along(trunk, (y + 0.6) / total);
        for (let i = 0; i < count; i++) {
            const az = base + (i / count) * 6.283 + R.signed() * 0.6;
            const elev = 0.05 + 0.6 * t + R.signed() * 0.2;
            const dir = v3.norm([Math.cos(az), Math.tan(elev), Math.sin(az)]);
            const len = Math.max(0.7, CR * env(t) * (0.7 + 0.5 * R()) / Math.max(0.55, Math.cos(elev)));
            const pts = curve(R, at.p, dir, len, 6, { pull: UP, bend: 0.3, noise: 0.45, droop: 0.04 });
            const r = Math.min(at.r * 0.55, 0.022 + 0.028 * len);
            const b = sk.branch(pts, pts.map((_, j) => r * Math.max(0.15, 1 - j / (pts.length - 1) * 0.85)), 2,
                { sway: pts.map((_, j) => 0.45 * j / (pts.length - 1)), style: 6 });
            const tipDir = v3.norm(v3.sub(pts[pts.length - 1], pts[pts.length - 2]));
            pad(sk, pts[pts.length - 1], tipDir, 0.9 + 0.55 * len * (0.6 + 0.5 * R()), crown, P, b.phase, R);
            // Side pads on the outer half, more on longer branches.
            const sides = Math.floor(len * 1.25 + R());
            for (let k = 0; k < sides; k++) {
                const a = along(b, 0.5 + 0.35 * R());
                const sdir = v3.norm(v3.add(v3.add(a.t, v3.mul(v3.norm(v3.cross(a.t, UP)), R.signed() * 1.2)), [0, 0.4, 0]));
                const sl = 0.4 + 0.5 * R();
                const sp = curve(R, a.p, sdir, sl, 3, { pull: UP, bend: 0.5, noise: 0.4 });
                sk.branch(sp, [a.r * 0.6, a.r * 0.45, a.r * 0.35, a.r * 0.25].slice(0, sp.length), 3, { sway: sp.map(() => 0.6), style: 6, phase: b.phase });
                pad(sk, sp[sp.length - 1], sdir, 0.65 + 0.55 * R(), crown, P, b.phase, R);
            }
        }
        y += 0.6 + R() * 0.6;
    }
    // The leader's last shoots.
    const tip = trunkPts[trunkPts.length - 1];
    pad(sk, [tip[0], H - 0.4, tip[2]], UP, 0.7, crown, P, 0, R, { up: 1.2 });
    return crown;
}

// ------------------------------------------------------------------------------------------------------- snag

// A dead tree still standing: its trunk broken off with splinters at the break, bark gone grey above the foot, dead
// branch stubs and a few longer dead branches. No foliage. Any species (its trunk's proportions and lower bark).
function growSnag(sk, P, species) {
    const R = sk.random, H = P.height;
    const broken = H * (0.55 + 0.4 * R());
    const lean = [R.signed() * 0.09, 1, R.signed() * 0.09];
    const pts = curve(R, [0, -0.6, 0], lean, broken + 0.6, Math.max(6, Math.round(broken / 1.2)), { bend: 0.04, noise: 0.03 });
    const L = lengths(pts), total = L[L.length - 1];
    const trunk = sk.branch(pts, L.map(l => P.trunkRadius * Math.max(0.05, Math.pow(1 - l / total * broken / H, 0.85))), 0, { phase: 0 });
    trunk.flare = P.flare ?? 0.3;
    trunk.upperStyle = { from: 0.4 + R() * 2.5, style: 5, color: [0.2, 0.19, 0.17] };
    // Splinters at the break.
    const top = pts[pts.length - 1], rTop = trunk.radii[trunk.radii.length - 1];
    const splinters = 3 + Math.floor(R() * 3);
    for (let i = 0; i < splinters; i++) {
        const az = (i / splinters) * 6.283 + R.signed() * 0.5;
        const start = v3.add(top, [Math.cos(az) * rTop * 0.55, -0.05, Math.sin(az) * rTop * 0.55]);
        const sp = curve(R, start, v3.norm([Math.cos(az) * 0.25 + R.signed() * 0.1, 1, Math.sin(az) * 0.25]), 0.25 + R() * 1.1, 2, { noise: 0.3 });
        sk.branch(sp, [rTop * 0.45, rTop * 0.2, 0.004], 2, { style: 5 });
    }
    // Dead branches: stubs, a few long ones, more toward the top.
    for (let y = 1.5 + R(); y < broken - 0.4; y += 0.5 + R() * 1.3) {
        const az = R() * 6.283, at = along(trunk, (y + 0.6) / total);
        const long = R() < 0.18 + 0.3 * y / broken;
        const len = long ? 0.6 + R() * 1.4 : 0.15 + R() * 0.4;
        const bp = curve(R, at.p, v3.norm([Math.cos(az), long ? 0.25 + 0.3 * R() : 0.05, Math.sin(az)]), len, long ? 5 : 2, { noise: 1.2, droop: 0.15 });
        sk.branch(bp, bp.map((_, j) => Math.min(at.r * 0.4, long ? 0.05 : 0.035) * Math.max(0.15, 1 - j / (bp.length - 1) * 0.85)), long ? 1 : 2, { style: 5 });
    }
    if (species.family !== 'palm') addRoots(sk, R, P.trunkRadius, 3 + Math.floor(R() * 3), 1.2);
    return { radius: Math.max(1, P.crownRadius * 0.3), mid: broken * 0.6, halfHeight: broken * 0.4, base: broken * 0.3, top: broken };
}

// ------------------------------------------------------------------------------------------------------- palm

function growPalm(sk, P) {
    const R = sk.random, H = P.height;
    const bendDir = v3.norm([R.signed(), 0, R.signed()]);
    const trunkPts = [];
    const segments = Math.round(H / 0.7);
    for (let i = 0; i <= segments; i++) {
        const s = i / segments;
        const y = -0.6 + (H + 0.6) * s;
        const off = P.curve * H * (s * s);
        trunkPts.push([bendDir[0] * off + R.signed() * 0.02, y, bendDir[2] * off + R.signed() * 0.02]);
    }
    const trunk = sk.branch(trunkPts, trunkPts.map((_, i) => P.trunkRadius * (1 + 0.5 * Math.exp(-i / segments * 12) - 0.2 * i / segments)), 0,
        { phase: 0, style: 4 });
    trunk.flare = 0.2;
    const top = trunkPts[trunkPts.length - 1];
    const crown = { radius: P.crownRadius, mid: top[1], halfHeight: 2.5, base: top[1] - 2.5, top: top[1] + 2 };
    const fronds = P.fronds;
    for (let f = 0; f < fronds; f++) {
        const az = f * 2.39996 + R.signed() * 0.2;
        const age = f / fronds; // later fronds are older and droop
        const elev = 1.1 - age * 1.7 + R.signed() * 0.15;
        const dead = age > 0.92;
        const dir = v3.norm([Math.cos(az) * Math.cos(elev), Math.sin(elev), Math.sin(az) * Math.cos(elev)]);
        const len = P.frondLength * (0.85 + 0.3 * R()) * (dead ? 0.8 : 1);
        const pts = curve(R, v3.add(top, [0, 0.2, 0]), dir, len, 8, { droop: dead ? 0.9 : 0.25 + age * 0.35, noise: 0.05 });
        const rachis = sk.branch(pts, pts.map((_, j) => 0.05 * (1 - j / pts.length * 0.85)), 2,
            { phase: R(), sway: pts.map((_, j) => 0.3 + 0.7 * j / (pts.length - 1)), style: 4 });
        const color = dead ? [0.16, 0.11, 0.05] : tint(P.leafColor, P.leafVariation, R);
        // Leaflets both sides, drooping, longest in the middle.
        const n = Math.round(len / P.leafletStep);
        for (let k = 2; k < n; k++) {
            const s = k / n;
            const a = along(rachis, s);
            const side = v3.norm(v3.cross(a.t, UP));
            for (const sign of [-1, 1]) {
                const llen = P.leafletLength * Math.sin(Math.PI * (0.15 + 0.85 * s)) * (0.85 + 0.3 * R());
                const ldir = v3.norm(v3.add(v3.add(v3.mul(side, sign), v3.mul(a.t, 0.55)), [0, -0.35 - 0.4 * R(), 0]));
                const lpts = curve(R, a.p, ldir, llen, 2, { droop: 0.6 });
                sk.foliage.push({
                    type: 'spray', points: lpts, width: P.leafletWidth, branch: sk.branches.length - 1, phase: rachis.phase,
                    sway: 0.4 + 0.6 * s, out: v3.norm(v3.add(outward(a.p, crown), [0, 0.6, 0])), fold: 0.35, color, tipColor: null,
                    seed: (R() * 4294967296) >>> 0, frond: true, lodKeep: R(),
                });
            }
        }
    }
    return crown;
}

// ------------------------------------------------------------------------------------------------------- shared

function tint(base, variation, R) {
    const v = R.signed() * variation, w = R.signed() * variation * 0.6;
    return [base[0] * (1 + v + w), base[1] * (1 + v), base[2] * (1 + v - w * 0.5)];
}

const FAMILIES = { broadleaf: growColonized, limbs: growBroadleaf, spruce: growSpruce, pine: growPine, palm: growPalm };

// A form's proportions against the species' mature tree (multipliers; space colonization's attractor and limb counts
// follow the crown's size).
const FORM_PARAMS = {
    young: { height: 0.42, trunkRadius: 0.3, crownRadius: 0.58, crownBase: 0.3, attractors: 0.3, limbs: 0.6, flare: 0.5 },
    old: { height: 1.08, trunkRadius: 1.6, crownRadius: 1.3, crownBase: 1.05, attractors: 1.35, flare: 1.5, lean: 2.2, trunkNoise: 1.8, forkSpread: 1.2 },
    snag: { height: 0.95, trunkRadius: 1.15 },
};

/**
 * Grow one archetype of a form (species.js FORMS). scale varies the species' size a little per variant. grown: the
 * species' forest-grown form (species.js FOREST_GROWN), for its mature variants listed there and its old form.
 */
export function growSkeleton(species, seed, form = 'mature', { variant = 0, grown = null } = {}) {
    const sk = new Skeleton(species, seed);
    const P = { ...species.params };
    const R = sk.random;
    const vary = 1 + R.signed() * 0.08;
    for (const k of ['height', 'crownRadius']) P[k] *= vary * (1 + R.signed() * 0.05);
    P.trunkRadius *= vary;
    if (grown && ((form === 'mature' && grown.variants.includes(variant)) || form === 'old')) {
        P.crownBase = Math.max(P.crownBase, grown.crownBase);
        P.trunkRadius *= grown.trunk;
    }
    for (const [k, m] of Object.entries(FORM_PARAMS[form] ?? {})) if (Number.isFinite(P[k])) P[k] = k === 'attractors' || k === 'limbs' ? Math.round(P[k] * m) : P[k] * m;
    sk.form = form;
    sk.crown = form === 'snag' ? growSnag(sk, P, species) : FAMILIES[species.family](sk, P, form);
    sk.params = P;
    return sk;
}

export { ENVELOPES, along, smooth };
