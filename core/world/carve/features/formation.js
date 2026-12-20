// Rock formations standing up from the ground: what remained where the rock around was worn away (owner's references:
// sandstone fins in rows, jointed tors of rounded blocks, a cap balanced on a pedestal). Additive: the feature's solid is
// the ground's union with the rock, which the insert meshes above the ground; the hole takes the terrain away under it.
//
// Kinds, each from its process:
//   fins     sandstone split along one set of joints and worn into slabs: tall, thin, in rows along the joints, domed on
//            top, thinning upwards, bulging; heights and spacing uneven.
//   tor      the hill's own rock (grit, granite) where it comes to the surface: an edge where the slope steepens, a tor
//            on a flat top. Jointed into big blocks with rounded arrises by two sets of upright joints and its beds; its
//            top the hill behind it, its front breaking down to a pale scree apron with blocks fallen from it.
//   hoodoo   a hard cap protecting a softer pedestal worn narrow under it: the cap wider than the pedestal's top.
//   spires   needles of a mountain's own rock on a ridge or spur, jointed the same way as fins but short along the
//            joints and tall: the land's rock, among slopes of it (they fit where the terrain is rock).
// Their bases reach into the ground (no rock floats); a debris apron at their foot. `prominence` scales their size and
// how far they lean out (1 realistic).

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

export const FORMATION_KINDS = ['fins', 'tor', 'hoodoo', 'spires'];
const MAX_PIECES = 24, PIECE_FLOATS = 8;   // x, y, along, across, height, base offset, lean, seed

function hash01(a, b) { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); }

/** The formation's pieces, metres from the patch centre: fins, a tor's blocks, a hoodoo's pedestal and cap. */
export function formationPieces(v) {
    const r = (k) => hash01(v.seed * 1.7, k), k = Math.max(0.3, v.prominence ?? 1), out = [];
    const c = Math.cos(v.jointRad), s = Math.sin(v.jointRad);
    const at = (along, across) => [c * along - s * across, s * along + c * across];
    if (v.kind === 'fins' || v.kind === 'spires') {
        // The bench the fins are cut from (its half length along the joints, half width across, height), then the joints:
        // slots across it at uneven spacing, each its own width, some stopping short of an end (fins joined there).
        const width = Math.min(MAX_PIECES - 1, Math.max(2, Math.round(v.count))) * v.spacing * 0.6;
        out.push({ xy: [0, 0], along: v.size, across: width / 2, height: v.height * k, base: 0, lean: 0, seed: 70 });
        let b = -width / 2 + v.spacing * (0.5 + 0.5 * r(9));
        for (let i = 0; b < width / 2 - 0.5 * v.spacing && out.length < MAX_PIECES; i++) {
            const stop = r(30 + i) < 0.3 ? (r(31 + i) < 0.5 ? -1 : 1) * v.size * (0.3 + 0.5 * r(32 + i)) : 0;
            out.push({ xy: at(0, b), along: stop, across: (0.6 + 1.6 * r(40 + i) * r(41 + i)) * Math.sqrt(k), height: 0, base: 0, lean: (r(50 + i) - 0.5) * 0.12, seed: 60 + i });
            b += v.thickness * (0.7 + 0.9 * r(20 + i));
        }
    } else if (v.kind === 'tor') {
        // The edge's band (its blocks are a joint lattice, made in the shader): half its length, half its depth into the hill.
        out.push({ xy: [0, 0], along: v.size, across: 0.5 * v.bandDepth, height: v.height * k, base: 0, lean: 0, seed: 180 });
    } else {
        // A pedestal and its cap: the cap wider than the pedestal's top by a third to a half of its width.
        const ped = v.height * k * (0.55 + 0.25 * r(200)), cap = v.height * k * (0.25 + 0.15 * r(201));
        out.push({ xy: [0, 0], along: v.size * 0.35, across: v.size * 0.3, height: ped, base: 0, lean: (r(202) - 0.5) * 0.15, seed: 210 });
        out.push({ xy: at((r(203) - 0.5) * 0.15 * v.size, 0), along: v.size * (0.45 + 0.2 * r(204)) * Math.min(1.5, 0.8 + 0.2 * k), across: v.size * (0.38 + 0.15 * r(205)), height: cap, base: ped * 0.94, lean: 0, seed: 211 });
    }
    return out;
}

// A tor's blocks (its clitter) reach this far from its middle, metres: further downhill (fallenBlocks).
const torReach = (v) => Math.max(v.size, v.bandDepth) + 30;
// How far it reaches out: its pieces (and for fins the platform), and the fallen blocks around them.
const extentOf = (v) => v.kind === 'tor' ? torReach(v) + 4 : (v.kind === 'fins' || v.kind === 'spires' ? Math.hypot(v.size, formationPieces(v)[0].across) * 1.1 + 20 : Math.max(...formationPieces(v).map(p => Math.hypot(...p.xy) + Math.max(p.along, p.across) * 1.4 + Math.abs(p.lean) * p.height))) * 1.25 + 8;
const topOf = (v) => Math.max(...formationPieces(v).map(p => p.base + p.height)) + 4;

/**
 * An edge's (a tor's) place on its hill: the plane of the ground over its band, which way is down and how steep; how far
 * its rock stands proud of the ground behind it (all of its height on a flat top, less where the hill falls: an edge),
 * how deep into the hill it goes (its front no higher than the rock is tall), and its front's height.
 */
function measureEdge(v, groundAt) {
    const d = 25, gx0 = (groundAt(d, 0) - groundAt(-d, 0)) / (2 * d), gy0 = (groundAt(0, d) - groundAt(0, -d)) / (2 * d);
    const s0 = Math.hypot(gx0, gy0), jointDown = [-Math.sin(v.jointRad), Math.cos(v.jointRad)];
    let down = s0 > 0.04 ? [-gx0 / s0, -gy0 / s0] : jointDown;
    // The plane over the band (least squares), in the band's frame: u down, w along.
    const fit = (dn) => {
        const al = [dn[1], -dn[0]];
        let n = 0, su = 0, sw = 0, sg = 0, suu = 0, sww = 0, suw = 0, sug = 0, swg = 0, lo = Infinity;
        for (let j = -3; j <= 3; j++) for (let i = -3; i <= 3; i++) {
            const u = j / 3 * 0.5 * v.bandDepth, w = i / 3 * v.size, x = dn[0] * u + al[0] * w, y = dn[1] * u + al[1] * w, g = groundAt(x, y);
            n++; su += u; sw += w; sg += g; suu += u * u; sww += w * w; suw += u * w; sug += u * g; swg += w * g; lo = Math.min(lo, g);
        }
        // the grid is symmetric: the cross terms vanish
        return { g0: sg / n, gu: (sug - su * sg / n) / (suu - su * su / n), gw: (swg - sw * sg / n) / (sww - sw * sw / n), lo };
    };
    let plane = fit(down);
    // Down the plane's own slope, if the band was laid across a different one.
    const al = [down[1], -down[0]], gx = down[0] * plane.gu + al[0] * plane.gw, gy = down[1] * plane.gu + al[1] * plane.gw, s = Math.hypot(gx, gy);
    if (s > 0.04) { down = [-gx / s, -gy / s]; plane = fit(down); }
    // On a flat top a tor, not an edge: no front for its top to fall to (a long band falling one way read as a ship's
    // hull), a band no deeper than it is long.
    const slope = Math.max(0, -plane.gu), flat = 1 - Math.min(1, Math.max(0, (slope - 0.08) / 0.17)), topFall = 0.12 * (1 - flat);
    const proud = v.height * (0.6 + 0.4 * (1 - Math.min(1, slope / 0.4)));
    const maxFront = Math.max(8, 2.5 * v.height);
    const bandD = Math.min(v.bandDepth, Math.max(6, (maxFront - proud) / Math.max(slope - topFall, 0.05)), v.size * (2 - 1.1 * flat));
    const backZ = plane.g0 + slope * bandD / 2;
    const frontH = Math.max(proud, slope * bandD + proud - topFall * bandD);
    // Its joints, after the band in the table: x its place, y its set (0 across the edge, 1 along it, 2 a bed), along
    // and height its plane's turn and dip, across its half width, base the lean of the rock beyond it.
    const table = new Float32Array(v.table), r = (k) => hash01(v.seed * 2.3 + 11, k);
    let i = 1;
    const put = (x, set, turn, half, dip, lean) => { if (i < MAX_PIECES) table.set([x, set, turn, half, dip, lean, 0, 300 + 7 * i], (i++) * PIECE_FLOATS); };
    // Across the edge: uneven spacing, some wide open, most narrow; turned and dipping a little each.
    for (let w = -v.size + v.spacing * (0.3 + 0.7 * r(1)), k = 0; w < v.size && i < MAX_PIECES - 5; k++) {
        put(w, 0, 0.3 * (r(10 + k) - 0.5), 0.12 + 0.7 * r(20 + k) ** 3, 0.25 * (r(30 + k) - 0.5), 0);
        w += v.spacing * (0.7 + 1.1 * r(40 + k) ** 1.5);
    }
    // Along it: one or two, the front blocks cut off by them, some of those leaning out.
    for (let k = 0; k < 1 + Math.floor(2 * r(50)); k++) {
        put(bandD * (0.35 + 0.45 * r(51 + k)), 1, 0.25 * (r(55 + k) - 0.5), 0.2 + 0.7 * r(60 + k) ** 2, 0.2 * (r(65 + k) - 0.5), r(70 + k) < 0.4 ? 0.04 + 0.08 * r(75 + k) : 0);
    }
    // Its beds: one to three, grooves near the surface.
    // (heights above baseZ, over the face: from the ground at its foot to its top)
    const baseZ = plane.lo - 3 - slope * 4, foot = backZ - slope * bandD - baseZ, span = slope * bandD + proud;
    for (let k = 0; k < 1 + Math.floor(3 * r(80)); k++) put(foot + span * (0.25 + 0.6 * r(81 + k)), 2, 0.03 * (r(85 + k) - 0.5), 0.12 + 0.15 * r(90 + k), 0, 0);
    return { ...v, table, pieceCount: i, downX: down[0], downY: down[1], slopeS: slope, bandD, proud, backZ, baseZ, topFall,
        frontH };
}

export const formation = {
    id: 'formation',
    // its land share is decided (turf on rock): drawn with a sharp edge (insertDraw.wgsl.js)
    crispLand: true,
    label: 'Rock formation',
    sections: [
        { title: 'Formation', open: true, params: [
            { key: 'kind', label: 'Kind', type: 'select', value: 'fins', options: FORMATION_KINDS.map(k => [k, k]) },
            { key: 'patchLength', label: 'Side (m)', value: 200, min: 48, max: 800, step: 8, digits: 0 },
            { key: 'jointAngle', label: 'Joints run (degrees)', value: 30, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'count', label: 'Fins', value: 6, min: 2, max: MAX_PIECES, step: 1, digits: 0 },
            { key: 'size', label: 'Size (m)', value: 30, min: 4, max: 120, step: 1, digits: 0 },
            { key: 'height', label: 'Height (m)', value: 34, min: 4, max: 120, step: 1, digits: 0 },
            { key: 'thickness', label: 'Fin thickness (m)', value: 5, min: 2, max: 30, step: 0.5, digits: 1 },
            { key: 'spacing', label: 'Fin spacing (m)', value: 16, min: 4, max: 60, step: 1, digits: 0 },
            { key: 'bandDepth', label: 'Tor: edge depth into the hill (m)', value: 24, min: 6, max: 48, step: 1, digits: 0 },
            { key: 'weathering', label: 'Weathering', value: 0.6, min: 0, max: 1 },
            { key: 'apron', label: 'Debris apron', value: 0.5, min: 0, max: 1 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        v.patchLength = Math.max(4, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.jointRad = (raw.jointAngle ?? 0) * Math.PI / 180;
        // Fins are sandstone wherever they stand (their own rock, not the province's); the others the land's.
        if (v.kind === 'fins' && !v.rockColor) v.rockColor = [0.36, 0.19, 0.11];
        const room = v.patchLength / 2 - v.margin - 2 * latticeMeters;
        for (let i = 0; i < 16 && extentOf(v) > room; i++) { v.size *= 0.88; if (v.kind === 'tor') v.bandDepth *= 0.9; else v.spacing *= 0.9; }
        if (v.size !== raw.size) notes.push(`Size ${v.size.toFixed(0)} m to fit the patch.`);
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n), r = extentOf(v) + lattice;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = (i + 0.5 - n / 2) * lattice, y = (j + 0.5 - n / 2) * lattice;
            if (Math.abs(x) < v.patchLength / 2 - v.margin - lattice && Math.abs(y) < v.patchLength / 2 - v.margin - lattice && Math.hypot(x, y) < r) mask[j * n + i] = 1;
        }
        return { width: n, height: n, mask };
    },

    /**
     * Each piece's footing: the lowest ground under it, less a little (it reaches into the ground); a tor's each its
     * own (its stacks stand where the hill is), the others' all one. A tor's hill too: which way is down, how steep,
     * and how much its ground falls over its reach.
     */
    measure(v, groundAt) {
        const ps = formationPieces(v), table = new Float32Array(MAX_PIECES * PIECE_FLOATS), c = Math.cos(v.jointRad), s = Math.sin(v.jointRad);
        const lowUnder = (p, f) => {
            let low = Infinity;
            for (let a = -1; a <= 1; a += 0.5) for (let b = -1; b <= 1; b += 0.5) low = Math.min(low, groundAt(p.xy[0] + c * a * f * p.along - s * b * f * p.across, p.xy[1] + s * a * f * p.along + c * b * f * p.across));
            return low;
        };
        const tor = v.kind === 'tor', low = Math.min(...ps.map(p => lowUnder(p, 1)));
        ps.forEach((p, i) => table.set([p.xy[0], p.xy[1], p.along, p.across, p.height, low - 1.5 + p.base, p.lean, p.seed], i * PIECE_FLOATS));
        const out = { ...v, measured: true, table, pieceCount: ps.length, footing: low };
        return tor ? measureEdge(out, groundAt) : out;
    },

    extent(v) {
        if (v.kind === 'tor') return { below: 4, above: (v.frontH ?? 40) + (v.proud ?? 10) + 6 };
        return { below: 4, above: topOf(v) + (v.measured ? Math.max(0, -(v.footing ?? 0)) : 20) + 4 };
    },

    uniforms: ['seed', 'kind', 'pieceCount', 'jointX', 'jointY', 'weathering', 'apron', 'finSpacing', 'downX', 'downY', 'slopeS', 'backZ', 'halfL', 'bandD', 'proud', 'topFall', 'jointS', 'bedS', 'baseZ', 'frontH', 'reach', ...ROCK_UNIFORMS],

    pack(v) {
        return {
            table: v.table ?? new Float32Array(MAX_PIECES * PIECE_FLOATS),
            uniforms: { seed: v.seed * 13.7, kind: FORMATION_KINDS.indexOf(v.kind), pieceCount: v.pieceCount ?? 0, jointX: Math.cos(v.jointRad), jointY: Math.sin(v.jointRad),
                weathering: v.weathering, apron: v.apron, finSpacing: v.thickness * 1.15, downX: v.downX ?? 0, downY: v.downY ?? 0,
                slopeS: v.slopeS ?? 0, backZ: v.backZ ?? 0, halfL: v.size, bandD: v.bandD ?? v.bandDepth ?? 1, proud: v.proud ?? 0, topFall: v.topFall ?? 0.12,
                jointS: v.spacing, bedS: v.thickness, baseZ: v.baseZ ?? 0, frontH: v.frontH ?? 0, reach: v.kind === 'tor' ? torReach(v) : 0, ...packRock(v, v.seed * 13.7) },
        };
    },

    views(v) {
        if (v.kind === 'tor' && v.measured) {
            // An edge from below its face (floor), and from aside and below (bridge).
            const dn = [v.downX, v.downY], al = [dn[1], -dn[0]], at = (u, w) => [dn[0] * u + al[0] * w, dn[1] * u + al[1] * w];
            return { floor: { eye: [...at(0.5 * v.bandD + 30, 0), 3], target: [...at(0.2 * v.bandD, 0), 0.5 * v.frontH] },
                bridge: { eye: [...at(0.5 * v.bandD + 22, 0.9 * v.size + 20), 6], target: [...at(0.2 * v.bandD, 0), 0.4 * v.frontH] } };
        }
        return { floor: { label: 'The formation', eye: [-0.9 * v.patchLength / 2, -0.3 * v.patchLength / 2, 4], target: [0, 0, 0.5 * v.height] } };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
struct FormationPiece { xy: vec2<f32>, along: f32, across: f32, height: f32, base: f32, lean: f32, seed: f32 }
fn formationPiece(i: u32) -> FormationPiece {
    let at = i * ${PIECE_FLOATS}u;
    return FormationPiece(vec2<f32>(featureTable(at), featureTable(at + 1u)), featureTable(at + 2u), featureTable(at + 3u), featureTable(at + 4u),
        featureTable(at + 5u), featureTable(at + 6u), featureTable(at + 7u));
}

// A rounded box: half sizes b, corners rounded by r.
fn roundBox(q: vec3<f32>, b: vec3<f32>, r: f32) -> f32 {
    let d = abs(q) - b + vec3<f32>(r);
    return length(max(d, vec3<f32>(0.0))) + min(max(d.x, max(d.y, d.z)), 0.0) - r;
}

// One piece's rock, below zero inside. Local frame: a along the joints, b across them, z up from its footing.
fn formationRock(p: FeaturePoint, k: FormationPiece) -> f32 {
    let rel = p.pos.xy - k.xy;
    let z = p.pos.z - k.base;
    let a = feature.jointX * rel.x + feature.jointY * rel.y - k.lean * z;
    let b = feature.jointX * rel.y - feature.jointY * rel.x;
    let t = clamp(z / max(k.height, 1.0), 0.0, 1.0);
    let w = feature.weathering;
    let seed = feature.seed + k.seed;
    var d: f32;
    if (feature.kind < 0.5) {
        // A fin: thinning upwards, its end rounding over into a domed top; bulging along and up it.
        // Smooth swells, not lumps (sandstone wears smooth).
        let thick = k.across * (1.0 - 0.35 * t) * (1.0 + w * 0.12 * noise3(vec3<f32>(a / 18.0, z / 20.0, seed)));
        let longHalf = k.along * (1.0 - 0.55 * pow(t, 2.5)) * (1.0 + w * 0.08 * noise3(vec3<f32>(b / 10.0, z / 30.0, seed + 3.0)));
        let dome = k.height * (1.0 + w * 0.08 * noise3(vec3<f32>(a / 12.0, 1.5, seed + 5.0)));
        let q = vec3<f32>(a / max(longHalf, 0.5), b / max(thick, 0.3), max(z, 0.0) / max(dome, 1.0));
        let f = pow(pow(abs(q.x), 4.0) + pow(abs(q.z), 3.0), 1.0 / 3.0);
        let e = vec2<f32>(f - 1.0, abs(q.y) - 1.0);
        d = (max(e.x, e.y) + length(max(e, vec2<f32>(0.0))) * 0.2) * min(thick, min(longHalf, dome) * 0.5);
        d = max(d, -z - 3.0);
        // Flutes: water and wind running down the faces, shallow grooves that run vertically.
        d += w * 0.35 * noise3(vec3<f32>(a / 2.2, b / 2.2, z / 28.0 + seed)) * bandLimit(2.2, p.cell);
    } else {
        // A block (a tor's, a pedestal, a cap): rounded as weathered granite is; a pedestal worn narrow towards its top.
        let narrow = select(1.0, 1.0 - 0.45 * t, feature.kind > 1.5 && k.base < 0.5 * k.height);
        let half = vec3<f32>(k.along * narrow, k.across * narrow, 0.5 * k.height);
        let round = min(min(half.x, half.y), half.z) * (0.35 + 0.35 * w);
        d = roundBox(vec3<f32>(a, b, z - 0.5 * k.height), half, round);
        // Its base runs down into the ground or the block under it.
        d = min(d, roundBox(vec3<f32>(a, b, z + 2.0), vec3<f32>(half.x * 0.92, half.y * 0.92, 2.5), round * 0.5));
        d += w * (0.06 * min(half.x, half.y) * noise3(p.pos / 6.0 + seed) + 0.25 * noise3(p.pos / 2.2 + seed + 4.0) * bandLimit(2.2, p.cell));
    }
    // Ledges of its beds on blocks (a tor's, a hoodoo's), not on fins: their faces are smooth from top to foot.
    if (feature.kind > 0.5 && feature.kind < 2.5) {
        var q2 = p;
        q2.bed = -p.pos.z;
        d += (rockAt(q2, a).x - 0.5) * feature.strata * 0.5;
    }
    return d;
}

// Blocks fallen from it, partly buried: on a jittered grid, more of them nearer (within reach of the centre).
fn fallenBlocks(p: FeaturePoint, reach: f32) -> f32 {
    let r = length(p.pos.xy);
    if (r > reach * 1.15) { return 1.0e3; }
    let size = 6.0;
    let base = floor(p.pos.xy / size);
    var best = 1.0e3;
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            let id = vec2<i32>(base) + vec2<i32>(x, y);
            let s = i32(feature.seed) * 3;
            let h0 = hash3(vec3<i32>(id, s));
            let c = (vec2<f32>(id) + 0.2 + 0.6 * vec2<f32>(hash3(vec3<i32>(id, s + 1)), hash3(vec3<i32>(id, s + 2)))) * size;
            // More of them downhill (where the hill is steep), the spread there longer.
            let down = vec2<f32>(feature.downX, feature.downY) * min(1.0, feature.slopeS / 0.25);
            let rel = c - down * 0.4 * reach;
            let dn = dot(rel, down);
            let near = 1.0 - smoothstep(0.45 * reach, reach, length(rel - down * dn * select(0.0, 0.4, dn > 0.0)));
            if (h0 > 0.22 * near * near) { continue; }
            let radius = 0.7 + 1.6 * pow(hash3(vec3<i32>(id, s + 3)), 2.0);
            if (radius < 0.7 * p.cell) { continue; }
            let ang = 6.28 * hash3(vec3<i32>(id, s + 4));
            var q = vec3<f32>(p.pos.xy - c, p.above + 0.2 * radius);
            q = vec3<f32>(cos(ang) * q.x - sin(ang) * q.y, sin(ang) * q.x + cos(ang) * q.y, q.z) / (radius * vec3<f32>(1.2, 0.9, 0.85));
            let qq = q * q;
            best = min(best, (sqrt(sqrt(dot(qq, qq))) - 1.0) * radius * 0.7 + 0.15 * noise3(p.pos / 1.5 + feature.seed) * bandLimit(1.5, p.cell));
        }
    }
    return best;
}

// Fins: the bench (piece 0) less the joints' slots (the others: their place across, a stop along, a half width).
fn finsRock(p: FeaturePoint) -> f32 {
    let bench = formationPiece(0u);
    let rel = p.pos.xy - bench.xy;
    let a = feature.jointX * rel.x + feature.jointY * rel.y;
    let b = feature.jointX * rel.y - feature.jointY * rel.x;
    let z = p.pos.z - bench.base;
    let w = feature.weathering;
    let seed = feature.seed;
    // The bench domed: highest along its middle, lower towards its edges and ends; the tops uneven.
    let u = vec2<f32>(a / max(bench.along, 1.0), b / max(bench.across, 1.0));
    let dome = 1.0 - 0.25 * pow(abs(u.y), 2.0) - 0.45 * pow(abs(u.x), 4.0);
    // Each fin its own height (the top varies across at the fins' spacing) and its own uneven crest.
    let finTop = 0.28 * noise3(vec3<f32>(b / (0.9 * feature.finSpacing + 0.5), 0.5, seed + 4.0)) + 0.1 * noise3(vec3<f32>(a / 20.0, b / 3.0, seed + 5.0));
    let top = bench.height * (dome + w * finTop + 0.04 * noise3(vec3<f32>(a / 8.0, b / 4.0, seed + 1.0)));
    // Its outline: each fin ends at its own place along the joints (the group's end is not one rounded mass).
    let reach = bench.along * (0.55 + 0.45 * noise3(vec3<f32>(b / (0.9 * feature.finSpacing + 0.5), 7.5, seed + 6.0)) + 0.15);
    let edge = max(abs(a) - reach, abs(b) - bench.across) + 0.08 * bench.along * noise3(vec3<f32>(a / 30.0, b / 30.0, seed + 2.0));
    var rock = smax(smax(edge, z - top, 2.0), -z - 3.0, 1.0);
    // The bedrock they are part of: a low slickrock platform round them, its edge rounded and uneven, before the soil.
    let platH = 1.5 + 2.5 * (0.5 + 0.5 * noise3(vec3<f32>(a / 40.0, b / 40.0, seed + 11.0)));
    let spread = 8.0 + 12.0 * (0.5 + 0.5 * noise3(vec3<f32>(a / 25.0, b / 25.0, seed + 12.0)));
    let platEdge = max(abs(a) - bench.along - spread, abs(b) - bench.across - spread);
    let platform = smax(platEdge, z - platH * (1.0 - smoothstep(-spread, 0.0, platEdge)) - 0.4 * noise3(vec3<f32>(a / 6.0, b / 6.0, seed + 13.0)), 3.0);
    // The joints: slots down from the top, widening upwards; the walls between them fluted.
    var slots = 1.0e3;
    for (var i = 1u; i < u32(feature.pieceCount); i++) {
        let k = formationPiece(i);
        let at = feature.jointX * (k.xy.y - bench.xy.y) - feature.jointY * (k.xy.x - bench.xy.x);
        let lean = k.lean * z;
        let half = k.across * (0.6 + 0.9 * smoothstep(0.0, 1.0, z / max(bench.height, 1.0))) * (1.0 + 0.3 * noise3(vec3<f32>(a / 12.0, z / 15.0, seed + k.seed)));
        var slot = abs(b - at - lean) - half;
        // Some stop short of an end: the fins on either side joined there.
        if (abs(k.along) > 0.5) { slot = max(slot, (a - k.along) * sign(k.along)); }
        // Not all the way down: a little rock left at the foot.
        slot = max(slot, 1.0 + 0.04 * bench.height - z);
        slots = min(slots, slot);
    }
    // Each fin's top rounds over its thickness where a joint meets it (weathered, not cut).
    rock = smax(rock, -slots, max(1.2, 0.35 * feature.finSpacing));
    rock += w * 0.3 * noise3(vec3<f32>(a / 2.2, b / 2.2, z / 26.0 + seed)) * bandLimit(2.2, p.cell);
    return smin(rock, max(platform, -z - 3.0), 2.0);
}


// ── A tor, an edge ──
// The hill's rock: one massive body (its top the hill behind it, standing proud of it; its front a face down to where the
// slope goes on), split by its joints into blocks: upright ones across the edge, a few along it (the blocks beyond them
// leaning out, some), and its beds near the surface. Frame: w along the edge, u down the hill from the band's back line,
// z up. The joints are the table's pieces after the first: x its place, y its set, along/height its plane's turn and
// dip, across its half width, base the lean of what is beyond it.

// The body before its joints; block: the place of the block it is in (hashed from the joints it is beyond): each block
// stands at its own height and reaches out its own way.
fn edgeBody(w: f32, u: f32, z: f32, block: u32) -> f32 {
    let s = feature.seed;
    let hb = hash3(vec3<i32>(i32(block), 17, 3));
    let hc = hash3(vec3<i32>(i32(block), 29, 5));
    let along = abs(w) / max(feature.halfL, 1.0);
    // Its front: ragged along it, each block out or back; nearer the back towards its ends.
    let reach = feature.bandD * (1.0 - pow(min(along, 1.0), 3.0)) * (0.8 + 0.3 * noise3(vec3<f32>(w / 14.0, 0.5, s + 51.0))) + 3.0 * (hc - 0.5);
    // Each block's face its own: leaning back, upright, or standing out over its foot; bulging.
    let hd = hash3(vec3<i32>(i32(block), 41, 7));
    let mid = feature.backZ - 0.5 * feature.frontH;
    let front = u - reach - (0.4 * hd - 0.25) * (z - mid) + 0.9 * noise3(vec3<f32>(w / 7.0, z / 8.0, s + 52.0)) + 0.4 * noise3(vec3<f32>(w / 2.5, z / 3.0, s + 54.0));
    // Its top: the hill behind it and the rock standing proud of it, a little lower to the front, lower to its ends;
    // each block's own, tilted its own way a little.
    let fade = 1.0 - smoothstep(0.45, 1.0, along);
    // (on a flat top: domed over the band, the blocks' heights more uneven: stacks, not one long top)
    let flat = 1.0 - smoothstep(0.08, 0.25, feature.slopeS);
    let across = (u / max(feature.bandD, 1.0)) * 2.0 - 1.0;
    let dome = 1.0 - flat * 0.45 * across * across;
    let level = feature.backZ + feature.proud * fade * dome * mix(0.55 + 0.9 * hb, 0.3 + 1.4 * hb, flat) - feature.topFall * u + 0.12 * (hc - 0.5) * w;
    let top = z - (level + 0.7 * noise3(vec3<f32>(w / 11.0, u / 11.0, s + 53.0)));
    let back = -u - 4.0;
    // Its ends: where its top has gone under the hill, mostly; ragged.
    let ends = (along - 1.15) * feature.halfL + 2.0 * noise3(vec3<f32>(u / 8.0, z / 8.0, s + 55.0));
    // Its arrises rounded by weathering, each block its own way.
    let round = 1.2 + 2.5 * hash3(vec3<i32>(i32(block), 43, 9));
    return smax(smax(front, top, round), smax(back, ends, 4.0), round);
}

fn edgeRock(p: FeaturePoint) -> f32 {
    let wu = edgeFrame(p);
    let w = wu.x;
    var u = wu.y;
    let z = p.pos.z;
    let outside = max(abs(w) - feature.halfL - 3.0, max(-u - 6.0, u - 1.3 * feature.bandD - 6.0));
    if (outside > 5.0) { return outside; }
    let n = u32(feature.pieceCount);
    let mid = feature.backZ - 0.5 * feature.frontH;
    // Which block: the joints it is beyond. What stands beyond a joint along the edge leans out (from its foot), where
    // that joint lets it.
    var block = 1u;
    for (var i = 1u; i < n; i++) {
        let k = formationPiece(i);
        if (k.xy.y < 0.5) {
            if (w - k.xy.x + k.along * u + k.height * (z - mid) > 0.0) { block += 7u * i; }
        } else if (k.xy.y < 1.5 && u - k.xy.x - k.along * w > 0.0) {
            block += 131u * i;
            // leaning from its foot, coming in over the joint's width (no jump there)
            if (k.base > 0.0) { u -= k.base * max(z - feature.baseZ - 4.0, 0.0) * smoothstep(0.0, 2.5, u - k.xy.x - k.along * w); }
        }
    }
    var d = edgeBody(w, u, z, block);
    for (var i = 1u; i < n; i++) {
        let k = formationPiece(i);
        // Open wider towards the top (weathered from above).
        let half = k.across * (1.0 + 0.08 * max(z - mid, 0.0));
        var slot: f32;
        // Joints wander a little and open unevenly along their length.
        let wander = 0.5 * noise3(vec3<f32>(u / 6.0 + w / 6.0, z / 6.0, feature.seed + k.seed));
        let open = half * (0.6 + 0.8 * (0.5 + 0.5 * noise3(vec3<f32>(u / 4.0 + w / 4.0, z / 4.0, feature.seed + k.seed + 3.0))));
        if (k.xy.y < 0.5) {
            slot = abs(w - k.xy.x + k.along * u + k.height * (z - mid) + wander) - open;
        } else if (k.xy.y < 1.5) {
            slot = abs(u - k.xy.x + k.along * w + k.height * (z - mid) + wander) - open;
        } else {
            // A bed: a groove along it near the surface, not through; at its own height in each block (the blocks
            // shifted along their joints) and only here and there: not one line along the edge.
            let shift = 2.0 * (hash3(vec3<i32>(i32(block), i32(k.seed), 11)) - 0.5);
            let here = noise3(vec3<f32>(w / 7.0, u / 7.0, feature.seed + k.seed + 5.0));
            slot = max(abs(z - feature.baseZ - k.xy.x - shift - k.along * u - 0.6 * noise3(vec3<f32>(w / 6.0, u / 6.0, feature.seed + k.seed))) - half * smoothstep(-0.1, 0.4, here), max(-d - 1.0, 0.2 - here));
        }
        d = smax(d, -slot, 0.7);
    }
    // The grit's surface: knobbly at a couple of metres, grainy finer.
    let s = feature.seed;
    return d + feature.weathering * (0.2 * noise3(p.pos / 2.6 + s) * bandLimit(2.6, p.cell) + 0.07 * noise3(p.pos / 0.8 + s + 3.0) * bandLimit(0.8, p.cell));
}

fn edgeFrame(p: FeaturePoint) -> vec2<f32> {
    let down = vec2<f32>(feature.downX, feature.downY);
    return vec2<f32>(dot(p.pos.xy, vec2<f32>(down.y, -down.x)), dot(p.pos.xy, down) + 0.5 * feature.bandD);
}

// The ground round it: scree banked at its foot on the downhill side, thinning away from it.
fn edgeGround(p: FeaturePoint, rock: f32) -> f32 {
    let wu = edgeFrame(p);
    let side = smoothstep(1.0, 5.0, wu.y) * (1.0 - smoothstep(0.8, 1.15, abs(wu.x) / max(feature.halfL, 1.0)));
    let talus = clamp(0.25 * feature.frontH, 0.5, 6.0) * side * exp(-max(rock, 0.0) / (4.0 + 0.4 * feature.frontH))
        * (0.7 + 0.3 * noise3(p.pos / 6.0 + feature.seed));
    return p.above - talus;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    if (feature.pieceCount < 0.5) { return p.above; }
    if (feature.kind > 0.5 && feature.kind < 1.5) {
        let rock = edgeRock(p);
        // soil banked against its foot and filling its joints there
        let soil = smin(edgeGround(p, rock), rock, 1.6);
        return min(soil, fallenBlocks(p, feature.reach));
    }
    if (feature.kind < 0.5 || feature.kind > 2.5) {
        let rock = min(finsRock(p), fallenBlocks(p, 1.6 * formationPiece(0u).along + 25.0));
        let apron = p.above - feature.apron * 2.5 * exp(-max(rock, 0.0) / 6.0) * (0.6 + 0.4 * noise3(p.pos / 5.0 + feature.seed));
        return min(apron, rock);
    }
    var rock = 1.0e3;
    for (var i = 0u; i < u32(feature.pieceCount); i++) {
        let k = formationPiece(i);
        if (length(p.pos.xy - k.xy) > max(k.along, k.across) * 1.5 + abs(k.lean) * k.height + 4.0) { continue; }
        // Pieces apart (a tor's joints stay open): a plain union.
        rock = min(rock, formationRock(p, k));
    }
    // The debris apron: the ground raised around the foot, fading out over some metres.
    let apron = p.above - feature.apron * 2.5 * exp(-max(rock, 0.0) / 6.0) * (0.6 + 0.4 * noise3(p.pos / 5.0 + feature.seed));
    return min(apron, rock);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    if (feature.kind > 0.5 && feature.kind < 1.5) {
        // Rock where the surface is the rock's or a fallen block's, soil elsewhere; soil and grass on its ledges and
        // creeping up its foot; pale scree (loose) at its foot downhill; the rock darker low down (damp, moss).
        let edge = edgeRock(p);
        let rock = min(edge, fallenBlocks(p, feature.reach));
        let ground = edgeGround(p, edge);
        // turf over its foot and on its ledges in patches: its edge ragged but sharp (turf on rock, not a fade)
        let ragged = 0.5 * noise3(p.pos / 1.6 + feature.seed) + 0.25 * noise3(p.pos / 0.6 + feature.seed + 4.0);
        let turf = max((1.0 - ground / 1.5) * smoothstep(0.55, 0.85, up), smoothstep(0.9, 0.98, up) * 0.55) + ragged;
        let land = max(smoothstep(-0.1, 0.5, rock - ground), smoothstep(0.42, 0.58, turf));
        let wu = edgeFrame(p);
        // the scree: only below a face (rock up the hill from here), in streaks down the slope, thinning out downhill
        let down = vec2<f32>(feature.downX, feature.downY);
        var up1 = p;
        up1.pos = vec3<f32>(p.pos.xy - down * (2.0 + 0.4 * feature.frontH), p.pos.z + 0.4 * feature.frontH);
        var up2 = p;
        up2.pos = vec3<f32>(p.pos.xy - down * (1.0 + 0.15 * feature.frontH), p.pos.z + 0.2 * feature.frontH);
        let face = 1.0 - smoothstep(0.0, 2.5, min(edgeRock(up1), edgeRock(up2)));
        let streaks = noise3(vec3<f32>(wu.x / 5.0, wu.y / 30.0, feature.seed + 9.0));
        let patches = noise3(p.pos / 3.0 + feature.seed + 19.0);
        let scree = 0.6 * face * smoothstep(-0.4, 0.3, streaks + 0.15) * smoothstep(-0.3, 0.4, patches) * smoothstep(0.5, 1.5, edge);
        var q = p;
        q.bed = -p.pos.z;
        let tint = rockAt(q, wu.x).y * mix(0.55, 1.0, smoothstep(0.0, 3.0, ground));
        return vec4<f32>(scree * land, tint, land * (1.0 - 0.8 * scree), 1.0);
    }
    // The ground around is land, the apron loose debris, the formation rock; soil and grass creep up the rock's foot,
    // unevenly, and lie on its level ledges.
    let creep = 1.0 - smoothstep(0.2, 1.2 + 1.5 * (0.5 + 0.5 * noise3(p.pos / 4.0 + feature.seed)), p.above);
    let land = max(smoothstep(0.75, 0.95, up) * (1.0 - smoothstep(0.4, 1.0, abs(p.above))), 0.75 * creep);
    let loose = smoothstep(0.5, 0.8, up) * (1.0 - smoothstep(1.0, 4.0, p.above)) * smoothstep(0.2, 0.6, p.above);
    var q = p;
    q.bed = -p.pos.z;
    return vec4<f32>(loose, rockAt(q, p.pos.x + p.pos.y).y, land, land);
}
`,
};
