// A waterfall's rock: where a river's drop is gathered at a lip (core/world/hydrology/riverFeatures.js, the river
// record's `waterfalls`), the hard bed it falls over. The water is the water system's own, drawn from the same record;
// this is only the rock round it, placed from the record so that the two agree:
//   - the lip: a caprock the river runs over, and under it an alcove cut back behind the falling sheet (the softer
//     rock below worn away by the spray and the pool's eddies), so the sheet falls in front of air;
//   - the cleft below: the fall has cut its way back upstream, leaving a short gorge whose walls stand upright
//     (the heightfield's banks there slope; the walls are rock added up to the banks' top), widening and lowering
//     downstream until the valley takes over.
// Frame: s down the river's own course from the lip (the record's centreline, its table), n across it, z above the
// anchor (the ground at the lip, the river's carved ground: the feature reads the channel the water carves). The
// walls follow the course as it bends and stand clear of the river's width there. `prominence` scales the alcove
// and the walls.

const PATH_POINTS = 16, PATH_FLOATS = 5;   // x, y (m from the patch centre), half width, arc from the lip, water level (over the anchor)

/** Where a point is along the course: [s, n, half width] (the course's ends extended straight). */
function pathAt(path, x, y) {
    let best = null;
    for (let i = 0; i + 1 < path.length; i++) {
        const [ax, ay, ah, as] = path[i], [bx, by, bh, bs] = path[i + 1], ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey || 1e-9;
        let t = ((x - ax) * ex + (y - ay) * ey) / l2;
        t = Math.min(i + 2 === path.length ? Infinity : 1, Math.max(i === 0 ? -Infinity : 0, t));
        const qx = ax + ex * t, qy = ay + ey * t, d = Math.hypot(x - qx, y - qy);
        if (!best || d < best.d) best = { d, s: as + (bs - as) * t, n: Math.sign(ex * (y - ay) - ey * (x - ax)) * d, hw: ah + (bh - ah) * Math.min(1, Math.max(0, t)) };
    }
    return best;
}

const hash01 = (a, b) => { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); };

export const falls = {
    id: 'falls',
    label: 'Waterfall rock',
    // Reads the river's carved ground (the channel), not the natural ground (carveSystem.js _prepare).
    carvedGround: true,
    sections: [
        { title: 'Fall', open: true, params: [
            { key: 'patchLength', label: 'Side (m)', value: 96, min: 32, max: 256, step: 8, digits: 0 },
            { key: 'heading', label: 'Downstream (degrees)', value: 0, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'drop', label: 'Drop (m)', value: 10, min: 2, max: 60, step: 0.5, digits: 1 },
            { key: 'halfWidth', label: 'River half width (m)', value: 3, min: 0.5, max: 30, step: 0.5, digits: 1 },
            { key: 'lipZ', label: 'Lip level over the anchor (m)', value: 0, min: -20, max: 20, step: 0.1, digits: 1 },
            { key: 'alcove', label: 'Alcove depth (m)', value: 4, min: 0, max: 20, step: 0.5, digits: 1 },
            { key: 'gorge', label: 'Cleft length (m)', value: 30, min: 0, max: 120, step: 1, digits: 0 },
            { key: 'weathering', label: 'Weathering', value: 0.8, min: 0, max: 1 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
            { key: 'seed', label: 'Seed', value: 7, min: 1, max: 99, step: 1, digits: 0 },
        ] },
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw };
        v.patchLength = Math.max(8, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.headingRad = (raw.heading ?? 0) * Math.PI / 180;
        const k = Math.max(0.3, raw.prominence ?? 1);
        v.alcoveM = raw.alcove * k;
        v.gorgeM = Math.min(raw.gorge * k, v.patchLength / 2 - v.margin - 8);
        return { values: v, notes: [], disabled: new Set() };
    },

    /** The lip, the alcove behind it and the cleft below along the river's course, with room for the walls' rims. */
    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n), edge = v.patchLength / 2 - v.margin - lattice;
        const c = Math.cos(v.headingRad), s = Math.sin(v.headingRad), path = v.path?.length >= 2 ? v.path : null;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = (i + 0.5 - n / 2) * lattice, y = (j + 0.5 - n / 2) * lattice;
            if (Math.abs(x) >= edge || Math.abs(y) >= edge) continue;
            const at = path ? pathAt(path, x, y) : { s: c * x + s * y, n: -s * x + c * y, hw: v.halfWidth };
            if (at.s > -(v.alcoveM + 8) && at.s < v.gorgeM + 6 && Math.abs(at.n) < at.hw + 14 + 0.6 * v.drop) mask[j * n + i] = 1;
        }
        return { width: n, height: n, mask };
    },

    /** The lip's level over the anchor (the river's carved ground at the lip). */
    measure(v, groundAt, { anchorM }) {
        return Number.isFinite(v.lipLevel) ? { ...v, lipZ: v.lipLevel - anchorM, anchorM, measured: true } : null;
    },

    extent(v) { return { below: v.drop + v.alcoveM + 4, above: v.drop + 6 }; },

    uniforms: ['seed', 'dirX', 'dirY', 'drop', 'halfWidth', 'lipZ', 'alcove', 'gorge', 'weathering'],

    pack(v) {
        // the course; without one (the lab) a straight line down the heading
        const table = new Float32Array(PATH_POINTS * PATH_FLOATS), c = Math.cos(v.headingRad), s = Math.sin(v.headingRad);
        const level = (q) => (Number.isFinite(q?.[4]) && Number.isFinite(v.anchorM) ? q[4] - v.anchorM : (v.lipZ ?? 0) - (q?.[3] ?? 0) * 0.02);
        for (let i = 0; i < PATH_POINTS; i++) {
            const q = v.path?.[i] ?? [c * (5 * i - 10), s * (5 * i - 10), v.halfWidth, 5 * i - 10];
            table.set([q[0], q[1], q[2], q[3], level(q)], i * PATH_FLOATS);
        }
        return { table, uniforms: { seed: v.seed * 7.3, dirX: Math.cos(v.headingRad), dirY: Math.sin(v.headingRad), drop: v.drop, halfWidth: v.halfWidth,
            lipZ: v.lipZ, alcove: v.alcoveM, gorge: v.gorgeM, weathering: v.weathering } };
    },

    views(v) {
        const c = Math.cos(v.headingRad), s = Math.sin(v.headingRad), at = (a, b) => [c * a - s * b, s * a + c * b];
        return { floor: { eye: [...at(Math.min(v.gorgeM, 28) + 6, 0.4 * v.halfWidth), v.lipZ - v.drop + 2], target: [...at(-1, 0), v.lipZ - 0.5 * v.drop] },
            bridge: { eye: [...at(18, v.halfWidth + 22), v.lipZ + 6], target: [...at(2, 0), v.lipZ - 0.5 * v.drop] } };
    },

    wgsl: /* wgsl */`
// Where a point is along the river's course: s (arc from the lip), n (signed, across), the half width there, and the
// unit normal across (to the n > 0 side). The course's ends go on straight.
struct FallsAt { s: f32, n: f32, hw: f32, level: f32, across: vec2<f32> }
fn fallsFrame(p: FeaturePoint) -> FallsAt {
    var best = FallsAt(0.0, 1.0e9, feature.halfWidth, feature.lipZ, vec2<f32>(0.0, 1.0));
    for (var i = 0u; i + 1u < ${PATH_POINTS}u; i++) {
        let a = vec4<f32>(featureTable(i * ${PATH_FLOATS}u), featureTable(i * ${PATH_FLOATS}u + 1u), featureTable(i * ${PATH_FLOATS}u + 2u), featureTable(i * ${PATH_FLOATS}u + 3u));
        let j = i + 1u;
        let b = vec4<f32>(featureTable(j * ${PATH_FLOATS}u), featureTable(j * ${PATH_FLOATS}u + 1u), featureTable(j * ${PATH_FLOATS}u + 2u), featureTable(j * ${PATH_FLOATS}u + 3u));
        let la = featureTable(i * ${PATH_FLOATS}u + 4u);
        let lb = featureTable(j * ${PATH_FLOATS}u + 4u);
        let e = b.xy - a.xy;
        var t = dot(p.pos.xy - a.xy, e) / max(dot(e, e), 1.0e-9);
        t = clamp(t, select(0.0, -1.0e9, i == 0u), select(1.0, 1.0e9, j + 1u == ${PATH_POINTS}u));
        let q = a.xy + e * t;
        let d = length(p.pos.xy - q);
        if (d < abs(best.n)) {
            let across = normalize(vec2<f32>(-e.y, e.x) + vec2<f32>(1.0e-9, 0.0));
            let side = select(-1.0, 1.0, dot(p.pos.xy - q, across) >= 0.0);
            best = FallsAt(mix(a.w, b.w, t), side * d, mix(a.z, b.z, clamp(t, 0.0, 1.0)), mix(la, lb, clamp(t, 0.0, 1.0)), across);
        }
    }
    return best;
}

// The cleft's walls stand this far from the river's line (m): clear of its width there, ragged, a little wider
// downstream.
fn fallsWallN(at: FallsAt) -> f32 {
    let side = sign(at.n) + 0.001;
    return at.hw + 1.8 + 0.06 * max(at.s, 0.0) + 1.0 * (0.5 + 0.5 * noise3(vec3<f32>(at.s / 5.0, side, feature.seed))) * feature.weathering;
}

// The alcove: air under the caprock behind the sheet, below zero inside. Its floor the pool's, its roof the cap's
// underside, domed; reaching back under the bed upstream and out to the sides past the river.
fn fallsAlcove(p: FeaturePoint, at: FallsAt) -> f32 {
    let sn = vec2<f32>(at.s, at.n);
    if (feature.alcove <= 0.05) { return 1.0e3; }
    let pool = feature.lipZ - feature.drop;
    let cap = max(1.2, 0.15 * feature.drop);
    let roof = feature.lipZ - 0.8 - cap;
    let mid = 0.5 * (pool + roof);
    let half = vec3<f32>(feature.alcove * 0.5 + 0.5, feature.halfWidth + 1.0 + 0.4 * feature.alcove, max(0.5 * (roof - pool), 0.5));
    let c = vec3<f32>(-0.5 * feature.alcove + 0.5, 0.0, mid);
    let q = (vec3<f32>(sn.x, sn.y, p.pos.z) - c) / half;
    // a flattened ball: its floor and roof flatter than its sides
    let r = pow(pow(abs(q.x), 2.5) + pow(abs(q.y), 2.5) + pow(abs(q.z), 3.0), 1.0 / 2.6);
    let w = feature.weathering;
    return (r - 1.0) * min(half.x, min(half.y, half.z)) + w * (0.35 * noise3(p.pos / 2.0 + feature.seed) + 0.12 * noise3(p.pos / 0.7 + feature.seed + 2.0) * bandLimit(0.7, p.cell));
}

// The cleft's walls: rock added where the banks slope, up to their top, from the walls' line outward; below zero inside.
fn fallsWalls(p: FeaturePoint, at: FallsAt) -> f32 {
    let s = at.s;
    if (s < -1.0 || s > feature.gorge + 4.0) { return 1.0e3; }
    let n = at.n;
    let wall = fallsWallN(at);
    // the bank's top: the ground some metres out from the wall's line; the least of three, so that where the ground
    // falls away behind the bank no wall stands up out of it as a fin
    let o = sign(n) * (wall + 0.3 * feature.drop) - n;
    let top = min(originalGround(p.pos.xy + at.across * (o + sign(n) * 4.0)),
        min(originalGround(p.pos.xy + at.across * (o + sign(n) * 9.0)), originalGround(p.pos.xy + at.across * (o + sign(n) * 16.0)))) - 0.4;
    // lower downstream, gone where the cleft ends
    let fade = 1.0 - smoothstep(0.55 * feature.gorge, feature.gorge, s);
    let reach = max(top - (feature.lipZ - feature.drop - 1.0), 0.0) * fade;
    let floorZ = top - reach;
    let w = feature.weathering;
    // The rock stands as a rim behind its face some metres thick, its top coming down to the ground behind (the
    // valley's slope goes on beyond it, not a platform out to the patch's edge).
    let band = 3.0 + 0.25 * feature.drop;
    let behind = smoothstep(0.4 * band, band, abs(n) - wall);
    let rim = mix(top, min(top, p.ground), behind) + 0.3 * noise3(vec3<f32>(s / 4.0, n / 4.0, feature.seed + 6.0));
    var d = max(wall - abs(n), p.pos.z - rim);
    d = max(d, floorZ - 2.0 - p.pos.z);
    // only on dry ground: where the river's carved ground there stands over its water (the drawn river is wider and
    // wavier than the record's line; rock never covers water)
    d = max(d, 1.5 * (at.level + 0.4 - p.ground));
    // jointed, rough face: upright grooves, knobs
    d += w * (0.3 * noise3(vec3<f32>(s / 2.5, n / 2.5, p.pos.z / 6.0) + feature.seed) + 0.1 * noise3(p.pos / 0.8 + feature.seed + 4.0) * bandLimit(0.8, p.cell));
    return d;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    let at = fallsFrame(p);
    var solid = min(p.above, fallsWalls(p, at));
    solid = smax(solid, -fallsAlcove(p, at), 0.6);
    return solid;
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    let at = fallsFrame(p);
    let sn = vec2<f32>(at.s, at.n);
    // Rock where the surface is the walls' or the alcove's (what this feature made); the ground's own look elsewhere,
    // steep or not (the terrain's slopes keep their own look). Wet, dark rock near the sheet and the pool.
    let walls = fallsWalls(p, at);
    let alcove = -fallsAlcove(p, at);
    // turf over the rim's top back from its edge, in ragged patches
    let edge = abs(at.n) - fallsWallN(at);
    let turf = smoothstep(0.82, 0.92, up) * smoothstep(0.5, 2.5, edge + 1.2 * noise3(p.pos / 2.0 + feature.seed + 8.0));
    // (the surface is this feature's where it moved off the ground: raised into a wall or cut into the alcove)
    let moved = smoothstep(0.15, 0.6, abs(p.above)) * (1.0 - smoothstep(0.5, 2.0, min(walls, alcove)));
    let rock = moved * (1.0 - turf);
    let land = 1.0 - rock;
    let wet = 1.0 - smoothstep(2.0, 10.0, length(vec2<f32>(sn.x, 0.5 * sn.y)));
    return vec4<f32>(0.0, mix(0.7, 0.2, wet), land, 1.0);
}
`,
};
