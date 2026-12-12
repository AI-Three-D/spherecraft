// The field of a free-standing rock: below zero in rock or soil, above in air.
// Needs `rock` (RockBuild) and `blocks` bound, and the noise helpers.

import { BLOCK_FLOATS, PLANE_FLOATS, ROOT } from './rockShapes.js';

/** Bytes of RockBuild. */
export const ROCK_BUILD_BYTES = 128;

export const ROCK_BUILD_WGSL = /* wgsl */`
struct RockBuild {
    lo: vec3<f32>, cell: f32,               // the grid's corner and cell size, metres
    cells: vec3<i32>, blocks: i32,
    beds: vec3<f32>, bed: f32,              // across the beds; their thickness
    jointA: vec3<f32>, ledge: f32,          // along two sets of joints; how far beds stand out, metres
    jointC: vec3<f32>, crack: f32,          // how much the joints have opened, 0..1
    round: f32, rough: f32, seed: f32, soil: f32,       // rounding of edges, roughness, seed; level of the soil
    hasSoil: f32, unit: f32, size: f32, apron: f32,     // metres per stored step; the rock's largest side; height of the earth at its foot
    pad1: vec4<f32>,
}
`;

export function packRockBuild(shape, grid, unit) {
    const f = new Float32Array(ROCK_BUILD_BYTES / 4), i = new Int32Array(f.buffer), { a, b, c } = shape.frame;
    f.set([...grid.lo, grid.cell], 0);
    i.set([...grid.cells, shape.blocks.length], 4);
    f.set([...b, shape.bed, ...a, shape.ledge, ...c, shape.crack], 8);
    f.set([shape.round, shape.rough, shape.seed * 7.31, shape.soil ?? 0, shape.soil === null ? 0 : 1, unit, Math.max(...shape.hi.map((h, k) => h - shape.lo[k])), shape.apron], 20);
    return f;
}

export const ROCK_FIELD_WGSL = /* wgsl */`
// The blocks alone: x distance (good near the surface), y the nearest block's tint.
fn blocksAt(p: vec3<f32>) -> vec2<f32> {
    var best = vec2<f32>(1.0e3, 0.5);
    let k = max(rock.round, 0.6 * rock.cell);
    for (var i = 0; i < rock.blocks; i++) {
        let at = i * ${BLOCK_FLOATS};
        let q = p - vec3<f32>(blocks[at], blocks[at + 1], blocks[at + 2]);
        if (length(q) - blocks[at + 3] > best.x + k) { continue; }
        var d = -1.0e3;
        let first = i32(blocks[at + 4]);
        let count = i32(blocks[at + 5]);
        for (var n = 0; n < count; n++) {
            let w = first + n * ${PLANE_FLOATS};
            d = smax(d, dot(q, vec3<f32>(blocks[w], blocks[w + 1], blocks[w + 2])) - blocks[w + 3], k);
        }
        if (d < best.x) { best.y = blocks[at + 6]; }
        best.x = smin(best.x, d, 0.5 * k);
    }
    return best;
}

// A crack every so often along one direction: 1 in its middle.
fn joint(u: f32, spacing: f32, salt: i32) -> f32 {
    let w0 = u / spacing;
    let w = w0 + 0.33 * sin(w0 * 2.3 + f32(salt));
    let open = smoothstep(0.5, 0.9, hash3(vec3<i32>(i32(floor(w + 0.5)), salt, i32(rock.seed))));
    return open * (1.0 - smoothstep(0.0, max(0.05, 0.9 * rock.cell), abs(fract(w + 0.5) - 0.5) * spacing));
}

fn rockOnly(at: vec3<f32>) -> vec2<f32> {
    // Straight down below the ground.
    let p = vec3<f32>(at.xy, max(at.z, ${ROOT}));
    // Planes are never quite flat.
    let bend = rock.rough * 0.42 * vec3<f32>(noise3(p / 4.3 + rock.seed), noise3(p / 4.3 + rock.seed + 31.0), noise3(p / 4.3 + rock.seed + 57.0));
    var d = blocksAt(p + bend);
    if (d.x > 1.6 || d.x < -1.6) { return d; }

    // Beds: each stands out or back a little, with a notch between it and the next.
    let u = dot(p + 0.5 * bend, rock.beds) / rock.bed + rock.seed;
    let c = u + 0.36 * sin(u * 1.7) + 0.1 * sin(u * 3.5);
    let i = i32(floor(c));
    let f = fract(c);
    let turn = clamp(1.6 * rock.cell / rock.bed, 0.12, 0.95);
    let here = mix(hash3(vec3<i32>(i, 5, i32(rock.seed))), hash3(vec3<i32>(i + 1, 5, i32(rock.seed))), smoothstep(1.0 - turn, 1.0, f));
    let notch = (1.0 - smoothstep(0.0, 0.5 * turn + 0.05, abs(f - 1.0 + 0.5 * turn))) * smoothstep(0.45, 1.0, hash3(vec3<i32>(i, 8, i32(rock.seed)))) * smoothstep(-0.3, 0.3, noise3(p / 3.3 + rock.seed + 71.0));
    let keep = bandLimit(2.0 * rock.bed, rock.cell);
    d.x += keep * rock.ledge * ((here - 0.5) + 0.7 * notch);

    let q = p + 0.6 * bend + 0.12 * vec3<f32>(noise3(p / 0.9), noise3(p / 0.9 + 9.0), noise3(p / 0.9 + 17.0));
    // Not the same cracks everywhere. (Nor by block: a jump where two blocks overlap would tear the surface.)
    let own = 5.0 * noise3(p / 8.0 + rock.seed + 91.0);
    let cracks = max(joint(dot(q, rock.jointA) + own, 3.1, 3), joint(dot(q, rock.jointC) + own, 4.0, 11));
    d.x += rock.crack * 0.34 * cracks * bandLimit(1.0, rock.cell);

    // Roughness: hollows and lumps, then chips with sharp ridges between them.
    d.x += rock.rough * (0.22 * noise3(p / 2.1 + rock.seed) * bandLimit(2.1, rock.cell)
        + 0.15 * (0.4 - abs(noise3(p / 1.15 - rock.seed))) * bandLimit(1.15, rock.cell)
        + 0.06 * (0.4 - abs(noise3(p / 0.46 + rock.seed))) * bandLimit(0.46, rock.cell));
    return d;
}

// How high the soil lies at a point: a low mound that falls off towards the slab's edge, which stays bare.
fn soilTop(xy: vec2<f32>) -> f32 {
    // Distance from the edge of the rock below.
    let side = blocksAt(vec3<f32>(xy, ${ROOT})).x;
    let ragged = 0.55 * noise3(vec3<f32>(xy / 2.6, rock.seed)) + 0.25 * noise3(vec3<f32>(xy / 0.9, rock.seed));
    let inside = -side - 0.75 + ragged;
    let mound = 0.2 * noise3(vec3<f32>(xy / 5.0, rock.seed + 3.0)) + 0.05 * noise3(vec3<f32>(xy / 1.1, rock.seed + 5.0)) * bandLimit(1.1, rock.cell);
    return rock.soil + mound + 0.2 * smoothstep(0.0, 4.0, inside) - 0.7 * (1.0 - smoothstep(0.0, 1.3, inside)) - 4.0 * (1.0 - smoothstep(-0.3, 0.1, inside));
}

// Earth that has gathered around the foot: highest at the rock, below the ground a metre or two away.
fn apronTop(xy: vec2<f32>) -> f32 {
    let away = max(blocksAt(vec3<f32>(xy, ${ROOT})).x, 0.0);
    let heap = 0.5 + 0.75 * noise3(vec3<f32>(xy / 3.1, rock.seed + 8.0)) + 0.2 * noise3(vec3<f32>(xy / 0.8, rock.seed + 9.0)) * bandLimit(0.8, rock.cell);
    // It runs out flat, so that its edge on the ground doesn't show.
    return rock.apron * clamp(heap, 0.1, 1.2) * exp(-away / 0.55) - 0.07 - 0.22 * away * away;
}
// Height over the soil, on top or around the foot.
fn overSoil(p: vec3<f32>) -> f32 {
    var s = 1.0e3;
    if (rock.apron > 0.0 && p.z < 1.5) { s = p.z - apronTop(p.xy); }
    if (rock.hasSoil > 0.5 && p.z > 0.0) { s = min(s, p.z - soilTop(p.xy)); }
    return s;
}

// x: the field, y: the block's tint, z: above zero where soil covers the rock.
fn rockParts(p: vec3<f32>) -> vec3<f32> {
    let r = rockOnly(p);
    let s = overSoil(p);
    if (s > 100.0) { return vec3<f32>(r, -1.0); }
    return vec3<f32>(smin(r.x, s, max(0.08, rock.cell)), r.y, r.x - s);
}
fn rockSolid(p: vec3<f32>) -> f32 { return rockParts(p).x; }
`;
