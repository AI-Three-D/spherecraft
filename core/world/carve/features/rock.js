// Rock styles: how walls are broken, apart from the shape they belong to.
//
// A style answers one question: at a point of a wall, how far does the rock
// stand back or out? It is asked with the place along the wall and the place
// in the rock's layers, so that layers run on from one feature to the next.
// Any generator can use it: add ROCK_SECTION to its controls, ROCK_UNIFORMS to
// its uniforms, packRock() to pack() and ROCK_WGSL to its wgsl.

import { ROCK_PIECES_WGSL } from './rockPieces.js';

export const THEMES = Object.freeze([[0, 'brown, layered'], [1, 'grey, massive']]);

export const ROCK_SECTION = Object.freeze({ title: 'Rock', open: false, params: [
    { key: 'theme', label: 'Theme', type: 'select', value: 0, options: THEMES },
    { key: 'stored', label: 'From stored pieces', type: 'toggle', value: false },
    { key: 'layer', label: 'Layer height (m)', value: 3.2, min: 0.8, max: 10 },
    { key: 'strata', label: 'Ledges (m)', value: 1.5, min: 0, max: 5 },
    { key: 'joints', label: 'Joints', value: 0.6, min: 0, max: 1 },
] });

export const ROCK_UNIFORMS = Object.freeze(['theme', 'stored', 'layer', 'strata', 'joints', 'rockSeed']);
export const packRock = (v, seed) => ({ theme: v.theme, stored: v.stored ? 1 : 0, layer: v.layer, strata: v.strata, joints: v.joints, rockSeed: seed });

export const ROCK_WGSL = /* wgsl */`
${ROCK_PIECES_WGSL}
// Brown: thin beds of uneven thickness, split by joints into blocks.
// x how far the rock stands back (0..1), y its tint (0..1).
fn layeredRock(bed: f32, s: f32, cell: f32) -> vec2<f32> {
    let c0 = -bed / feature.layer + feature.rockSeed;
    let c = c0 + 0.38 * sin(c0 * 1.5) + 0.12 * sin(c0 * 3.3 + 1.0);   // uneven thickness (still increasing)
    let i = i32(floor(c));
    let f = c - floor(c);
    let seed = i32(feature.rockSeed);
    let a = hash3(vec3<i32>(i, seed, 3));
    let b = hash3(vec3<i32>(i + 1, seed, 3));
    // Transitions take at least one and a half cells: narrower ones come out as teeth.
    let edge = smoothstep(1.0 - clamp(1.5 * cell / feature.layer, 0.2, 0.9), 1.0, f);
    var back = mix(a, b, edge);
    // Vertical joints split some layers into blocks standing at different depths. Others are whole.
    let blocky = smoothstep(0.35, 0.85, hash3(vec3<i32>(i, seed, 9))) * smoothstep(-0.35, 0.35, noise3(vec3<f32>(s * 0.021, bed * 0.05, 6.5)));
    let blockLength = feature.layer * (1.4 + 3.4 * hash3(vec3<i32>(i, seed, 5)) * hash3(vec3<i32>(i, seed, 6)));
    let w0 = s / blockLength + 17.0 * a + 0.25 * noise3(vec3<f32>(s * 0.11, bed * 0.16, 4.5));
    let w = w0 + 0.35 * sin(w0 * 2.3);
    let j = i32(floor(w));
    let fw = w - floor(w);
    let ja = hash3(vec3<i32>(j, i, seed + 11));
    let jb = hash3(vec3<i32>(j + 1, i, seed + 11));
    let turn = clamp(1.5 * cell / blockLength, 0.14, 0.9);
    let block = mix(ja, jb, smoothstep(1.0 - turn, 1.0, fw)) - 0.5;
    let crack = (1.0 - smoothstep(0.0, 0.5 * turn + 0.06, abs(fw - 1.0 + 0.5 * turn))) * 0.14 / turn;
    back += blocky * feature.joints * bandLimit(feature.layer * 1.5, cell) * (0.75 * block + 0.3 * crack) * (1.0 - edge);
    let tint = mix(hash3(vec3<i32>(i, seed, 7)), hash3(vec3<i32>(i + 1, seed, 7)), edge);
    let keep = bandLimit(feature.layer * 2.0, cell);
    // Colours also come in groups of beds, which coarse meshes keep.
    let g0 = -bed / (feature.layer * 7.0) + 0.5 * feature.rockSeed;
    let g = g0 + 0.4 * sin(g0 * 1.7);
    let group = mix(hash3(vec3<i32>(i32(floor(g)), seed, 8)), hash3(vec3<i32>(i32(floor(g)) + 1, seed, 8)), smoothstep(1.0 - clamp(1.5 * cell / (feature.layer * 7.0), 0.12, 0.9), 1.0, fract(g)));
    // Dark stains run down from the beds.
    let stain = smoothstep(0.0, 0.7, noise3(vec3<f32>(s * 0.17, bed * 0.018, 2.5)) + 0.5 * noise3(vec3<f32>(s * 0.045, bed * 0.012, 7.5)));
    let colour = 0.5 + 0.55 * (group - 0.5) + 0.5 * (tint - 0.5) * keep;
    return vec2<f32>(mix(0.5, back, keep), clamp(colour - 0.3 * stain, 0.0, 1.0));
}

// One set of tall slabs: x how far back (0..1), y how close to the crack beside it (0..1).
fn slabs(s: f32, h: f32, wide: f32, high: f32, seed: i32, cell: f32) -> vec2<f32> {
    // Cracks wander and fork: their columns are warped differently at different heights.
    let w0 = s / wide + 0.45 * noise3(vec3<f32>(s / wide * 0.35, h / high * 0.9, f32(seed) + 0.5)) + 0.16 * noise3(vec3<f32>(s / wide * 1.3, h / high * 3.1, f32(seed) + 4.5));
    let w = w0 + 0.28 * sin(w0 * 2.1);                     // uneven widths (still increasing)
    let j = i32(floor(w));
    let fw = w - floor(w);
    // Each column breaks at its own heights, along slanting and arched edges.
    let r0 = h / high + 7.0 * hash3(vec3<i32>(j, seed, 1)) + 0.7 * (fw - 0.5) * (hash3(vec3<i32>(j, seed, 2)) - 0.5) - 0.22 * (1.0 - 4.0 * (fw - 0.5) * (fw - 0.5));
    let r = r0 + 0.3 * sin(r0 * 1.9);
    let i = i32(floor(r));
    let fr = r - floor(r);
    let here = hash3(vec3<i32>(j, i, seed));
    let above = hash3(vec3<i32>(j, i + 1, seed));
    let open = smoothstep(0.3, 0.9, hash3(vec3<i32>(j + i32(step(0.5, fw)), seed, 6)));
    let side = min(fw, 1.0 - fw) * wide;
    return vec2<f32>(mix(here, above, smoothstep(1.0 - clamp(1.5 * cell / high, 0.1, 0.9), 1.0, fr)), open * (1.0 - smoothstep(0.0, max(0.8, 1.3 * cell), side)) * min(1.0, 0.6 / cell));
}

// Grey: high faces that shed slabs, split by cracks of every depth.
fn massiveRock(bed: f32, s: f32, cell: f32) -> vec2<f32> {
    let seed = i32(feature.rockSeed) + 50;
    let h = -bed;
    let big = feature.layer * 4.4;
    let small = feature.layer * 1.5;
    let a = slabs(s, h, big, big * 2.3, seed, cell);
    let b = slabs(s + 0.25 * h, h, small, small * 2.6, seed + 7, cell);
    // Small slabs only where part of the face has come off.
    let shed = smoothstep(-0.1, 0.4, noise3(vec3<f32>(s * 0.035, h * 0.022, feature.rockSeed)));
    var back = 0.5 + bandLimit(big, cell) * (1.1 * (a.x - 0.5) + 0.75 * feature.joints * a.y);
    back += bandLimit(small, cell) * shed * feature.joints * (0.7 * (b.x - 0.5) + 0.35 * b.y);
    back += 0.5 * noise3(vec3<f32>(s * 0.06, h * 0.045, feature.rockSeed + 2.0)) * bandLimit(16.0, cell);
    // Dark streaks down the face.
    let tint = 0.55 + 0.35 * noise3(vec3<f32>(s * 0.16, h * 0.012, 2.0)) + 0.2 * noise3(vec3<f32>(s * 0.03, h * 0.03, 5.0)) + 0.2 * (a.x - 0.5);
    return vec2<f32>(back, clamp(tint, 0.0, 1.0));
}

fn computedRock(bed: f32, s: f32, cell: f32) -> vec2<f32> {
    if (feature.theme > 0.5) { return massiveRock(bed, s, cell); }
    return layeredRock(bed, s, cell);
}

// x how far the rock stands back, around 0.5 and mostly within 0..1 (times feature.strata metres); y its tint (0..1).
fn rockAt(p: FeaturePoint, s: f32) -> vec2<f32> {
    // Layers are not quite level.
    let bed = p.bed - 1.3 * noise3(vec3<f32>(p.pos.xy * 0.017, feature.rockSeed));
    if (feature.stored > 0.5) { return storedRock(bed, s, p.cell); }
    return computedRock(bed, s, p.cell);
}
`;
