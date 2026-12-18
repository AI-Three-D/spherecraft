// @ts-nocheck
// The ground layer's props (ECOLOGY_FOUNDATION_PLAN.md F10; GroundProps.js, propMeshes.js): mushrooms, stones,
// boulders, fallen logs, stumps and anthills under a stand, from its ecosystem's densities (ecology.json rocks,
// deadfall, fungi, fauna).
//
// Scatter: one thread per patch of the grass's table this frame (patchesMain). Every patch on the finest lattice holds
// its own candidates (the cell hash of its patch, ECO_LAYERS.GROUND_COVER), so a prop lies in one patch only and is the
// same however the patches are grouped into blocks far off. Each kept prop is chosen for its mesh's level of detail by
// its size in pixels and written into that draw's region, counted straight into its indirect draw.
//
// Drawn: opaque, the meshes from shared buffers, lit as the grass is (sun and sky at its patch, under the canopy).

import { CACTUS_RIBS, LOG_AXIS, PROP_LODS, PROP_MESHES, PROP_SURFACE } from './propMeshes.js';
import { MIRE_POOLS } from '../terrain/materials/floorLayers.js';

/** Instances each mesh can draw at each level of detail. */
export const PROP_CAP = 4096;
/** Bytes of an instance. */
export const PROP_INSTANCE_BYTES = 32;
/** Stands the props table holds (as the floor's community: grassWgsl.js FLOOR_STANDS). */
export const PROP_STANDS = 64;

const mesh = name => { const i = PROP_MESHES.indexOf(name); if (i < 0) throw new Error(name); return `${i}u`; };
const n = x => (Number.isInteger(x) ? `${x}.0` : `${x}`);

/** The scatter, for the grass's compute module (it declares frame, patches, control, ground, the ecology field). */
export function buildPropsComputeWGSL({ biome }) {
    return /* wgsl */`
// ---- The ground layer's props (groundProps.wgsl.js) ----
// Per stand (its id, mushrooms, stones, boulders), (logs, stumps, mounds, cacti): per square metre of its floor; then
// its kinds as bits (bitcast): bark (PROP_BARK), mushrooms (PROP_FUNGI), the mounds' kind (0 anthills, 1 termites), and
// 1 for an open community (no trees: its props wherever it is, not by a canopy's cover).
struct PropTable { head: vec4<u32>, stands: array<vec4<f32>, ${3 * PROP_STANDS}> };
@group(0) @binding(13) var<storage, read_write> props: array<vec4<u32>>;
@group(0) @binding(14) var<storage, read_write> propArgs: array<atomic<u32>>;
@group(0) @binding(15) var<uniform> propTable: PropTable;
const PROP_CAP: u32 = ${PROP_CAP}u;
const PROP_LODS: u32 = ${PROP_LODS}u;

struct PropDensity { a: vec4<f32>, b: vec4<f32>, kinds: vec4<u32> };
fn propDensity(stand: u32) -> PropDensity {
    for (var s = 0u; s < propTable.head.x; s++) {
        let a = propTable.stands[s * 3u];
        if (u32(a.x + 0.5) == stand) { return PropDensity(a, propTable.stands[s * 3u + 1u], bitcast<vec4<u32>>(propTable.stands[s * 3u + 2u])); }
    }
    return PropDensity(vec4<f32>(0.0), vec4<f32>(0.0), vec4<u32>(0u));
}
// One of the kinds a mask holds (its set bits), by u (0..1).
fn propPick(mask: u32, u: f32) -> u32 {
    var n = u32(u * f32(max(countOneBits(mask), 1u)));
    for (var b = 0u; b < 8u; b++) {
        if ((mask & (1u << b)) == 0u) { continue; }
        if (n == 0u) { return b; }
        n--;
    }
    return 0u;
}
// How many of something a patch holds, for n expected: n's whole part, and one more by its fraction.
fn propCount(expected: f32, u: f32, most: u32) -> u32 {
    return min(u32(expected) + select(0u, 1u, u < fract(expected)), most);
}
// A stone's rock: 0 granite, 1 gneiss, 2 basalt, 3 sandstone, by the province here (biomeLithology: basalt, granite,
// sediment); one in eight from elsewhere, as ice leaves erratics.
fn propMineral(rocks: vec3<f32>, h: u32) -> u32 {
    let u = u01(h);
    if (u01(pcg(h)) < 0.12) { return min(u32(u * 4.0), 3u); }
    if (u < rocks.x) { return 2u; }
    if (u < rocks.x + rocks.y) { return select(0u, 1u, u01(pcg(h + 1u)) < 0.25); }
    return 3u;
}
// A point of the drawn ground in a block (f in patches from its corner), from the camera.
// Whether the ground propGround last placed a prop on is a river's or lake's bed as the terrain draws it (its mud,
// past the waterline: tileBeds, as the grass reads it): nothing lies in the water, as nothing grows there (propEmit
// drops it). propBedsOn: the patch's tile has beds (its head's flag, as the grass's).
var<private> propBedsOn: bool = false;
var<private> propInBed: bool = false;
fn propGround(F: GroundFace, d: vec2<i32>, P: vec2<u32>, shift: u32, ancestor: u32, part: vec2<f32>, layer: i32, lod: u32, f: vec2<f32>) -> vec3<f32> {
    let t = groundInTile(P, shift, f);
    propInBed = propBedsOn && textureSampleLevel(tileBeds, clampSampler, texelUv(part + t / f32(1u << ancestor)), layer, 0.0).r > 0.5;
    let h = groundDrawnHeight(layer, ancestor, part, lod, t);
    return groundPlace(F, vec2<f32>(d) + f, h).rel;
}

struct Prop {
    mesh: u32,
    rel: vec3<f32>,     // where it stands, from the camera
    size: f32,          // across (m): how far it is seen
    yaw: f32,
    moss: f32,          // how much moss grows on its top (0..1)
    scale: vec3<f32>,   // its mesh's scale along, up, across
    seed: f32,
    level: vec2<f32>,   // the level part of its up (east, north): the ground's slope, or less
    code: u32,          // a stone's rock, a log's or stump's bark (+ 8 for a log: it lies along x)
};
// Kept if in view and big enough to see: into its mesh's draw at the level of detail its size in pixels asks for.
// The share of the current patch's ground under open water (set per patch, the field's: ecologyTexelsAt): nothing
// lies in a mire's pools.
var<private> propPoolShare: f32 = 0.0;
fn propEmit(p: Prop, patchLight: vec2<f32>, canopy: vec4<f32>) {
    if (propInBed) { return; }
    // (Pools only on flat ground: terrainPass.wgsl.js poolFlat, by the sine of the slope.)
    let poolFlat = 1.0 - smoothstep(0.03, 0.1, length(p.level));
    if (propPoolShare > 0.0 && floorPool(normalize(frame.camera.xyz + p.rel) * frame.up.w, propPoolShare * poolFlat, 0.05).x > 0.15) { return; }
    let distance = length(p.rel);
    var light = patchLight;
    if (canopy.y < 0.999) {
        let crownT = canopy.z * canopy.z;
        let mean = canopy.y + (1.0 - canopy.y) * crownT;
        light.x = saturate(light.x / max(mean, 1.0e-3) * canopyDappleFar(canopy.y, crownT, normalize(frame.camera.xyz + p.rel), frame.up.w, frame.sunDir.xyz, distance));
    }
    // Seen to where it is a pixel and a half across, or the patches' reach.
    let end = min(p.size / (1.5 * frame.ambient.w), frame.dist.x);
    if (distance > end) { return; }
    let radius = 0.6 * max(p.scale.x, max(p.scale.y, p.scale.z)) + 0.05;
    let centre = p.rel + frame.up.xyz * (0.4 * p.scale.y);
    for (var k = 0; k < 5; k++) {
        if (dot(frame.planes[k].xyz, centre) + frame.planes[k].w < -radius) { return; }
    }
    // It sinks into the ground over the last fifth of its reach: nothing pops out of sight.
    let sink = step3(0.8 * end, end, distance) * (p.scale.y + 0.02);
    let pixels = p.size / max(distance * frame.ambient.w, 1.0e-6);
    let lod = select(select(2u, 1u, pixels > 15.0), 0u, pixels > 60.0);
    let region = p.mesh * PROP_LODS + lod;
    let slot = atomicAdd(&propArgs[region * 5u + 1u], 1u);
    if (slot >= PROP_CAP) { atomicSub(&propArgs[region * 5u + 1u], 1u); return; }
    let at = (region * PROP_CAP + slot) * 2u;
    props[at] = vec4<u32>(bitcast<vec3<u32>>(p.rel - frame.up.xyz * sink), pack2x16float(vec2<f32>(p.yaw, p.moss)));
    props[at + 1u] = vec4<u32>(pack2x16float(p.scale.xy), pack2x16float(vec2<f32>(p.scale.z, p.seed)), pack2x16snorm(p.level),
        pack4x8unorm(vec4<f32>(light, 0.0, f32(p.code) / 255.0)));
}

@compute @workgroup_size(64)
fn propsMain(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= min(atomicLoad(&control[0]), MAX_PATCHES)) { return; }
    let head = patches[id.x * 4u];
    let more = patches[id.x * 4u + 1u];
    let d = vec2<i32>(i32(head.x & 0xFFFFu) - 32768, i32(head.x >> 16u) - 32768);
    let slot = head.y & 15u;
    let shift = (head.y >> 4u) & 15u;
    let ancestor = (head.y >> 8u) & 15u;
    let lod = (head.y >> 12u) & 15u;
    let span = (head.y >> 16u) & 7u;
    let layer = i32(head.z & 4095u);
    propBedsOn = head.z >= 4096u;
    let F = ground.faces[slot];
    let face = u32(F.anchor.z);
    let P = vec2<u32>(F.anchor.xy + d);
    let part = vec2<f32>((P >> vec2<u32>(shift)) & vec2<u32>((1u << ancestor) - 1u)) / f32(1u << ancestor);
    let partScale = 1.0 / f32(1u << ancestor);
    // The sun and sky at the patch, under the canopy (patchesMain), and the ground's slope.
    let light = unpack2x16unorm(more.y);
    // Its canopy (patchesMain): each prop's sun fleck of it (canopyDapple), about the patch's mean.
    let canopy = unpack4x8unorm(patches[id.x * 4u + 3u].w);
    let level = clamp(unpack2x16float(patches[id.x * 4u + 3u].z), vec2<f32>(-0.9), vec2<f32>(0.9));
    let metres = F.dv.w;
    let area = F.na.w;
    ${biome ? `let climate = textureSampleLevel(climateMap, clampSampler, part + groundInTile(P, shift, vec2<f32>(0.5 * f32(span))) * partScale, layer, 0.0);
    let rocks = biomeLithology(climate.a);
    // Moss on stones and wood where the air is damp, none in a desert.
    let damp = step3(0.35, 0.6, climate.g);` : `let rocks = vec3<f32>(0.0, 1.0, 0.0);
    let damp = 1.0;`}
    for (var j = 0u; j < span; j++) {
        for (var i = 0u; i < span; i++) {
            let q = P + vec2<u32>(i, j);
            let e = ecologyAtPatch(face, q, vec2<f32>(0.5));
            if (e.status == ECO_UNKNOWN) { continue; }
            let f0 = vec2<f32>(f32(i), f32(j));
            let world = frame.camera.xyz + propGround(F, d, P, shift, ancestor, part, layer, lod, f0 + 0.5);
            // The patch's stand as the terrain draws the ground and the grass grows it (ecologyStandChoice, the realized
            // stands), and its share of ground under a mire's water (the field's, between its texels: ecologyTexelsAt).
            let worldN = normalize(world) * frame.up.w;
            let tex = ecologyTexelsAtPatch(face, q, vec2<f32>(0.5), worldN, false);
            let stand = ecologyStandChoice(tex, worldN, 0.0);
            if (stand == 0u) { continue; }
            let dens = propDensity(stand);
            propPoolShare = ${MIRE_POOLS ? 'tex.pool' : '0.0'};   // (floorLayers.js MIRE_POOLS)
            let presence = select(floorPresence(e.cover), 1.0, dens.kinds.w != 0u);
            if (presence <= 0.0 || dot(dens.a.yzw, vec3<f32>(1.0)) + dot(dens.b, vec4<f32>(1.0)) <= 0.0) { continue; }
            let h0 = ecoCellHash(face, q.x, q.y, 3u, 0u);

            // Mushrooms in clusters of a kind, where the ground suits them (patches some metres across).
            let fungal = 2.6 * step3(0.42, 0.72, ecoNoise3(world / 7.0, 401u));
            let clusters = propCount(dens.a.y * area * presence * fungal / 2.2, u01(ecoDraw(h0, 0u)), 3u);
            for (var c = 0u; c < clusters; c++) {
                let hc = ecoDraw(h0, 10u + c);
                // The ecosystem's kinds (boletes, fly agarics, chanterelles, russulas); chanterelles in larger groups.
                let kind = ${mesh('bolete')} + propPick(dens.kinds.y, u01(pcg(hc)));
                let members = 1u + u32(u01(pcg(hc + 1u)) * select(2.99, 4.99, kind == ${mesh('chanterelle')}));
                let middle = f0 + vec2<f32>(u01(pcg(hc + 2u)), u01(pcg(hc + 3u)));
                let grow = mix(0.7, 1.25, u01(pcg(hc + 4u)));
                for (var m = 0u; m < members; m++) {
                    let hm = pcg(hc + (m + 5u) * 0x9E3779B9u);
                    let off = (vec2<f32>(u01(hm), u01(pcg(hm))) - 0.5) * (0.4 / metres);
                    let f = clamp(middle + off, f0, f0 + vec2<f32>(0.999));
                    let s = grow * mix(0.55, 1.1, u01(pcg(hm + 1u)));
                    propEmit(Prop(kind, propGround(F, d, P, shift, ancestor, part, layer, lod, f), 0.12 * s, u01(pcg(hm + 2u)) * 6.2831853, 0.0,
                        vec3<f32>(s), u01(pcg(hm + 3u)), level * 0.25, 0u), light, canopy);
                }
            }
            // Stones, most of them small; some moss on the larger under a canopy.
            let stones = propCount(dens.a.z * area * presence, u01(ecoDraw(h0, 1u)), 8u);
            for (var s = 0u; s < stones; s++) {
                let hs = ecoDraw(h0, 20u + s);
                let size = mix(0.05, 0.4, pow(u01(pcg(hs + 1u)), 2.2));
                let shapeU = u01(pcg(hs + 2u));
                let kind = select(select(${mesh('stone-round')}, ${mesh('stone-angular')}, shapeU > 0.45), ${mesh('stone-flat')}, shapeU > 0.8);
                let f = f0 + vec2<f32>(u01(hs), u01(pcg(hs)));
                propEmit(Prop(kind, propGround(F, d, P, shift, ancestor, part, layer, lod, f), size, u01(pcg(hs + 3u)) * 6.2831853,
                    presence * damp * u01(pcg(hs + 4u)) * step3(0.12, 0.3, size),
                    size * vec3<f32>(1.0, mix(0.75, 1.15, u01(pcg(hs + 5u))), mix(0.7, 1.1, u01(pcg(hs + 6u)))), u01(pcg(hs + 7u)), level,
                    propMineral(rocks, pcg(hs + 8u))), light, canopy);
            }
            // Boulders: seen far, mossy under a canopy.
            if (propCount(dens.a.w * area * presence, u01(ecoDraw(h0, 2u)), 1u) > 0u) {
                let hb = ecoDraw(h0, 40u);
                let size = mix(0.5, 2.2, pow(u01(pcg(hb + 1u)), 1.6));
                let kind = select(${mesh('boulder-round')}, ${mesh('boulder-angular')}, u01(pcg(hb + 2u)) < 0.55);
                let f = f0 + vec2<f32>(u01(hb), u01(pcg(hb)));
                propEmit(Prop(kind, propGround(F, d, P, shift, ancestor, part, layer, lod, f), size, u01(pcg(hb + 3u)) * 6.2831853,
                    presence * damp * mix(0.3, 1.0, u01(pcg(hb + 4u))),
                    size * vec3<f32>(1.0, mix(0.8, 1.1, u01(pcg(hb + 5u))), mix(0.75, 1.05, u01(pcg(hb + 6u)))), u01(pcg(hb + 7u)), level * 0.6,
                    propMineral(rocks, pcg(hb + 8u))), light, canopy);
            }
            // Fallen logs: hollow or rotten through, of spruce, pine or birch, moss on many.
            if (propCount(dens.b.x * area * presence, u01(ecoDraw(h0, 3u)), 1u) > 0u) {
                let hl = ecoDraw(h0, 50u);
                let girth = mix(0.18, 0.45, u01(pcg(hl + 1u)));
                let hollow = u01(pcg(hl + 2u)) < 0.3;
                let bark = propPick(dens.kinds.x, u01(pcg(hl + 3u)));
                let f = f0 + vec2<f32>(u01(hl), u01(pcg(hl)));
                propEmit(Prop(select(${mesh('log-rotten')}, ${mesh('log-hollow')}, hollow), propGround(F, d, P, shift, ancestor, part, layer, lod, f),
                    girth * 3.0, u01(pcg(hl + 4u)) * 6.2831853, damp * saturate(mix(0.0, 1.0, u01(pcg(hl + 5u))) + select(0.3, 0.0, hollow)),
                    vec3<f32>(mix(2.0, 7.0, u01(pcg(hl + 6u))), girth, girth), u01(pcg(hl + 7u)), level, bark + 8u), light, canopy);
            }
            // Stumps, old ones mossy.
            if (propCount(dens.b.y * area * presence, u01(ecoDraw(h0, 4u)), 1u) > 0u) {
                let ht = ecoDraw(h0, 60u);
                let girth = mix(0.3, 0.65, u01(pcg(ht + 1u)));
                let tall = girth * mix(0.35, 1.3, pow(u01(pcg(ht + 2u)), 1.5));
                let bark = propPick(dens.kinds.x, u01(pcg(ht + 3u)));
                let f = f0 + vec2<f32>(u01(ht), u01(pcg(ht)));
                propEmit(Prop(${mesh('stump')}, propGround(F, d, P, shift, ancestor, part, layer, lod, f), max(girth, tall), u01(pcg(ht + 4u)) * 6.2831853,
                    damp * u01(pcg(ht + 5u)), vec3<f32>(girth, tall, girth), u01(pcg(ht + 6u)), level * 0.3, bark), light, canopy);
            }
            // Cacti: barrels, columns, and saguaros with their arms (scaled evenly).
            if (propCount(dens.b.w * area * presence, u01(ecoDraw(h0, 6u)), 1u) > 0u) {
                let hk = ecoDraw(h0, 80u);
                let kindU = u01(pcg(hk + 1u));
                let f = f0 + vec2<f32>(u01(hk), u01(pcg(hk)));
                let at = propGround(F, d, P, shift, ancestor, part, layer, lod, f);
                let yaw = u01(pcg(hk + 2u)) * 6.2831853;
                if (kindU < 0.35) {
                    let wide = mix(0.3, 0.6, u01(pcg(hk + 3u)));
                    propEmit(Prop(${mesh('cactus-barrel')}, at, wide * 1.4, yaw, 0.0, vec3<f32>(wide, wide * mix(0.9, 1.6, u01(pcg(hk + 4u))), wide),
                        u01(pcg(hk + 5u)), vec2<f32>(0.0), ${(CACTUS_RIBS['cactus-barrel'] - 2) / 2}u), light, canopy);
                } else if (kindU < 0.75) {
                    let tall = mix(1.0, 3.5, pow(u01(pcg(hk + 3u)), 1.5));
                    let girth = mix(0.22, 0.4, u01(pcg(hk + 4u)));
                    propEmit(Prop(${mesh('cactus-column')}, at, tall, yaw, 0.0, vec3<f32>(girth, tall, girth), u01(pcg(hk + 5u)), vec2<f32>(0.0),
                        ${(CACTUS_RIBS['cactus-column'] - 2) / 2}u), light, canopy);
                } else {
                    let s = mix(0.7, 1.3, u01(pcg(hk + 3u)));
                    propEmit(Prop(${mesh('cactus-armed')}, at, 3.4 * s, yaw, 0.0, vec3<f32>(s), u01(pcg(hk + 5u)), vec2<f32>(0.0),
                        ${(CACTUS_RIBS['cactus-armed'] - 2) / 2}u), light, canopy);
                }
            }
            // Mounds: wood ants' of needles, or termites' clay spires.
            if (propCount(dens.b.z * area * presence, u01(ecoDraw(h0, 5u)), 1u) > 0u) {
                let ha = ecoDraw(h0, 70u);
                let f = f0 + vec2<f32>(u01(ha), u01(pcg(ha)));
                let at = propGround(F, d, P, shift, ancestor, part, layer, lod, f);
                if (dens.kinds.z == 1u) {
                    let wide = mix(0.6, 1.4, u01(pcg(ha + 1u)));
                    let tall = wide * mix(1.1, 2.0, u01(pcg(ha + 3u)));
                    propEmit(Prop(${mesh('termite-mound')}, at, tall, u01(pcg(ha + 2u)) * 6.2831853, 0.0,
                        vec3<f32>(wide, tall, wide * mix(0.85, 1.1, u01(pcg(ha + 4u)))), u01(pcg(ha + 5u)), vec2<f32>(0.0), 0u), light, canopy);
                } else {
                    let wide = mix(0.8, 1.8, u01(pcg(ha + 1u)));
                    propEmit(Prop(${mesh('anthill')}, at, wide, u01(pcg(ha + 2u)) * 6.2831853, 0.0,
                        vec3<f32>(wide, wide * mix(0.32, 0.5, u01(pcg(ha + 3u))), wide * mix(0.85, 1.1, u01(pcg(ha + 4u)))), u01(pcg(ha + 5u)), level * 0.3, 0u), light, canopy);
                }
            }
        }
    }
}
`;
}

/** The props drawn: vertex and fragment. frameWGSL: the grass's Frame struct. */
export function buildPropsDrawWGSL({ frameWGSL }) {
    const S = PROP_SURFACE;
    return /* wgsl */`${frameWGSL}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> props: array<vec4<u32>>;

struct In { @location(0) p: vec3<f32>, @location(1) n: vec3<f32>, @location(2) c: vec4<f32> };
struct Out {
    @builtin(position) clip: vec4<f32>,
    @location(0) rel: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) local: vec3<f32>,                       // the mesh's point at its instance's scale (m)
    @location(3) colour: vec4<f32>,                      // albedo or occlusion, surface
    @location(4) @interpolate(flat) look: vec4<f32>,     // sun, sky (at its patch), moss, seed
    @location(5) @interpolate(flat) up: vec3<f32>,       // its up
    @location(6) @interpolate(flat) scale: vec3<f32>,
    @location(7) @interpolate(flat) code: u32,
    @location(8) @interpolate(flat) along: vec3<f32>,     // its x axis (the mesh's frame: along, up, along x up)
};

@vertex
fn vsMain(v: In, @builtin(instance_index) ii: u32) -> Out {
    let r0 = props[ii * 2u];
    let r1 = props[ii * 2u + 1u];
    let yawMoss = unpack2x16float(r0.w);
    let zSeed = unpack2x16float(r1.y);
    let s = vec3<f32>(unpack2x16float(r1.x), zSeed.x);
    let lv = unpack2x16snorm(r1.z);
    let lk = unpack4x8unorm(r1.w);
    let east = frame.east.xyz;
    let north = frame.north.xyz;
    let n = normalize(lv.x * east + lv.y * north + sqrt(max(1.0 - dot(lv, lv), 0.0)) * frame.up.xyz);
    let ahead = cos(yawMoss.x) * east + sin(yawMoss.x) * north;
    let along = normalize(ahead - n * dot(ahead, n));
    let across = cross(along, n);
    let lp = v.p * s;
    let world = bitcast<vec3<f32>>(r0.xyz) + along * lp.x + n * lp.y + across * lp.z;
    var o: Out;
    o.clip = frame.clip * vec4<f32>(world, 1.0);
    let ln = v.n / s;
    o.normal = normalize(along * ln.x + n * ln.y + across * ln.z);
    o.rel = world;
    o.local = lp;
    o.colour = vec4<f32>(v.c.rgb * v.c.rgb, v.c.a * 255.0);
    o.look = vec4<f32>(lk.x, lk.y, yawMoss.y, zSeed.y);
    o.up = n;
    o.along = along;
    o.scale = s;
    o.code = u32(lk.w * 255.0 + 0.5);
    return o;
}

fn pcgp(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}
fn hashp(c: vec3<i32>) -> f32 {
    let u = vec3<u32>(c + vec3<i32>(1 << 20));
    return f32(pcgp(u.x ^ pcgp(u.y ^ pcgp(u.z))) >> 8u) / 16777216.0;
}
// Value noise (0..1) over a point of the mesh.
fn vnoise(p: vec3<f32>) -> f32 {
    let i = vec3<i32>(floor(p));
    let f = p - floor(p);
    let w = f * f * (3.0 - 2.0 * f);
    let a = mix(hashp(i), hashp(i + vec3<i32>(1, 0, 0)), w.x);
    let b = mix(hashp(i + vec3<i32>(0, 1, 0)), hashp(i + vec3<i32>(1, 1, 0)), w.x);
    let c = mix(hashp(i + vec3<i32>(0, 0, 1)), hashp(i + vec3<i32>(1, 0, 1)), w.x);
    let e = mix(hashp(i + vec3<i32>(0, 1, 1)), hashp(i + vec3<i32>(1, 1, 1)), w.x);
    return mix(mix(a, b, w.y), mix(c, e, w.y), w.z);
}
// A pattern of this many cycles per metre, faded to its mean as a pixel spans a cycle (no shimmer far off).
fn fine(value: f32, mean: f32, perMetre: f32, pixel: f32) -> f32 { return mix(value, mean, smoothstep(0.25, 0.7, perMetre * pixel)); }

// A stone's rock: granite speckled, gneiss banded, basalt dark, sandstone warm and layered; lichen on any.
fn rockAlbedo(mineral: u32, p: vec3<f32>, seed: f32, pixel: f32) -> vec3<f32> {
    let mottle = 0.65 * vnoise(p * 5.0 + seed * 37.0) + 0.35 * vnoise(p * 13.0 + 3.1);
    var c = vec3<f32>(0.0);
    switch (mineral) {
        case 0u: {
            c = mix(vec3<f32>(0.18, 0.165, 0.155), vec3<f32>(0.25, 0.215, 0.195), mottle);
            let g1 = fine(vnoise(p * 160.0), 0.5, 160.0, pixel);
            let g2 = fine(vnoise(p * 130.0 + 17.0), 0.5, 130.0, pixel);
            c = mix(c, vec3<f32>(0.04, 0.038, 0.036), smoothstep(0.68, 0.76, g1) * 0.9);
            c = mix(c, vec3<f32>(0.32, 0.21, 0.175), smoothstep(0.66, 0.74, g2) * 0.8);
            c = mix(c, vec3<f32>(0.38, 0.37, 0.35), smoothstep(0.7, 0.78, 1.0 - g2) * 0.6);
        }
        case 1u: {
            // Its foliation tilted as the stone lies, the bands uneven in width.
            let warp = vnoise(p * 3.0 + seed * 11.0);
            let tilt = normalize(vec3<f32>(cos(seed * 40.0), 1.2, sin(seed * 40.0)));
            let band = fine(0.5 + 0.5 * sin(dot(p, tilt) * 34.0 + 7.0 * warp), 0.5, 5.5, pixel);
            c = mix(vec3<f32>(0.11, 0.105, 0.105), vec3<f32>(0.22, 0.21, 0.195), smoothstep(0.2, 0.8, band)) * (0.85 + 0.3 * mottle);
        }
        case 2u: {
            c = vec3<f32>(0.062, 0.062, 0.066) * (0.8 + 0.4 * mottle) * (0.9 + 0.2 * fine(vnoise(p * 90.0), 0.5, 90.0, pixel));
        }
        default: {
            let layers = fine(0.5 + 0.5 * sin(p.y * 70.0 + 3.0 * vnoise(p * 4.0)), 0.5, 11.0, pixel);
            c = mix(vec3<f32>(0.25, 0.17, 0.11), vec3<f32>(0.34, 0.25, 0.17), 0.6 * mottle + 0.4 * layers);
        }
    }
    // Lichens: pale grey-green rosettes and orange specks.
    let lichen = smoothstep(0.66, 0.72, vnoise(p * 11.0 + seed * 71.0));
    c = mix(c, vec3<f32>(0.30, 0.32, 0.25), lichen * 0.75);
    c = mix(c, vec3<f32>(0.30, 0.16, 0.05), smoothstep(0.82, 0.86, vnoise(p * 23.0 + 40.0)) * 0.35);
    return c;
}
// Bark (PROP_BARK): spruce grey-brown in flakes, pine red-brown in plates, birch white with dark dashes, beech smooth
// grey, oak deeply furrowed, a rainforest tree's pale and smooth, mottled with lichen. along: up the stem.
fn barkAlbedo(kind: u32, p: vec3<f32>, along: f32, pixel: f32) -> vec3<f32> {
    let flake = fine(vnoise(p * 45.0 + vec3<f32>(along * 15.0, 0.0, 0.0)), 0.5, 45.0, pixel);
    switch (kind) {
        case 3u: {
            let mottle = vnoise(p * 9.0);
            return mix(vec3<f32>(0.20, 0.20, 0.19), vec3<f32>(0.30, 0.295, 0.28), mottle) * (0.92 + 0.16 * flake);
        }
        case 4u: {
            // Furrows running up the stem, ridges between them.
            let ridge = fine(smoothstep(0.3, 0.7, vnoise(vec3<f32>(along * 3.0, p.y * 40.0 + p.z * 40.0, p.x * 40.0) + 0.3 * vnoise(p * 12.0))), 0.5, 40.0, pixel);
            return mix(vec3<f32>(0.04, 0.035, 0.03), vec3<f32>(0.16, 0.14, 0.12), ridge);
        }
        case 6u: {
            // Deadwood bleached in the sun: silver-grey, split along its grain.
            let crack = fine(smoothstep(0.62, 0.7, vnoise(vec3<f32>(along * 3.0, p.y * 30.0 + p.z * 30.0, p.x * 30.0))), 0.1, 30.0, pixel);
            return mix(vec3<f32>(0.30, 0.29, 0.27), vec3<f32>(0.46, 0.44, 0.40), flake) * (1.0 - 0.6 * crack);
        }
        case 5u: {
            let lichen = smoothstep(0.55, 0.7, vnoise(p * 7.0 + 3.0));
            return mix(vec3<f32>(0.26, 0.24, 0.20), vec3<f32>(0.40, 0.40, 0.34), lichen) * (0.9 + 0.2 * flake);
        }
        case 2u: {
            let dash = fine(smoothstep(0.72, 0.8, vnoise(vec3<f32>(along * 9.0, p.y * 60.0 + p.z * 60.0, p.x * 60.0))), 0.15, 60.0, pixel);
            let patchDark = smoothstep(0.6, 0.75, vnoise(p * 6.0));
            return mix(mix(vec3<f32>(0.44, 0.42, 0.38), vec3<f32>(0.06, 0.055, 0.05), max(dash, patchDark * 0.8)), vec3<f32>(0.24, 0.22, 0.19), 0.25);
        }
        case 1u: {
            let plates = fine(smoothstep(0.35, 0.65, vnoise(p * 14.0 + vec3<f32>(along * 6.0))), 0.5, 14.0, pixel);
            return mix(vec3<f32>(0.075, 0.05, 0.038), vec3<f32>(0.18, 0.11, 0.07), plates) * (0.85 + 0.3 * flake);
        }
        default: {
            return mix(vec3<f32>(0.075, 0.06, 0.05), vec3<f32>(0.17, 0.145, 0.12), flake);
        }
    }
}

@fragment
fn fsMain(in: Out) -> @location(0) vec4<f32> {
    // Metres a pixel spans on the mesh, for fading the fine patterns (worked out before any branch).
    let pixel = max(length(dpdx(in.local)), length(dpdy(in.local)));
    let distance = length(in.rel);
    let V = -in.rel / max(distance, 0.001);
    var N = normalize(in.normal);
    if (dot(N, V) < 0.0) { N = -N; }
    let surface = u32(in.colour.a + 0.5);
    let p = in.local;
    let seed = in.look.w;
    let kind = in.code & 7u;
    let lying = (in.code & 8u) != 0u;
    let occlusion = in.colour.rgb;
    var albedo = in.colour.rgb;
    var mossy = 0.0;
    var gloss = 0.0;
    switch (surface) {
        case ${S.spotted}u: {
            // A fly agaric's warts: white flecks on the red, where the cap faces up.
            let cell = floor(p * 55.0);
            let centre = (cell + 0.25 + 0.5 * vec3<f32>(hashp(vec3<i32>(cell)), hashp(vec3<i32>(cell) + 7), hashp(vec3<i32>(cell) + 13))) / 55.0;
            let wart = (1.0 - smoothstep(0.0035, 0.0055, length(p - centre))) * step(0.5, hashp(vec3<i32>(cell) + 29));
            albedo = mix(albedo, vec3<f32>(0.66, 0.62, 0.54), wart * smoothstep(0.1, 0.4, dot(N, in.up)));
            gloss = 0.5;
        }
        case ${S.rock}u: {
            // Damp stone under a canopy (where moss grows on it) is darker.
            albedo = rockAlbedo(kind, p, seed, pixel) * occlusion * mix(1.0, 0.72, saturate(in.look.z * 1.5));
            mossy = 1.0;
            // Rough, craggy faces: two octaves of relief in the stone's own frame, faded as they shrink under pixels.
            let k1 = 1.0 - smoothstep(0.1, 0.3, pixel * 5.0);
            let k2 = 1.0 - smoothstep(0.1, 0.3, pixel * 16.0);
            if (k1 > 0.0) {
                let e = 0.02;
                let q = p + seed * 13.0;
                let b0 = vnoise(q * 5.0) + 0.45 * k2 * vnoise(q * 16.0 + 7.0);
                let g = vec3<f32>(vnoise((q + vec3<f32>(e, 0.0, 0.0)) * 5.0) + 0.45 * k2 * vnoise((q + vec3<f32>(e, 0.0, 0.0)) * 16.0 + 7.0),
                                  vnoise((q + vec3<f32>(0.0, e, 0.0)) * 5.0) + 0.45 * k2 * vnoise((q + vec3<f32>(0.0, e, 0.0)) * 16.0 + 7.0),
                                  vnoise((q + vec3<f32>(0.0, 0.0, e)) * 5.0) + 0.45 * k2 * vnoise((q + vec3<f32>(0.0, 0.0, e)) * 16.0 + 7.0)) - b0;
                let gl = g / e * 0.035 * k1;
                let gw = in.along * gl.x + in.up * gl.y + cross(in.along, in.up) * gl.z;
                N = normalize(N - (gw - N * dot(gw, N)));
                // Hollows darker.
                albedo *= mix(1.0, 0.8 + 0.3 * b0 / 1.45, k1);
            }
        }
        case ${S.bark}u: {
            albedo = barkAlbedo(kind, p, select(p.y, p.x, lying), pixel) * occlusion;
            mossy = 1.0;
        }
        case ${S.wood}u: {
            // The cut: year rings about the stem's middle, weathered grey with age.
            let r = select(length(p.xz), length(vec2<f32>(p.y - ${n(LOG_AXIS)} * in.scale.y, p.z)), lying);
            let ring = fine(smoothstep(0.35, 0.65, fract(r * 140.0 + 0.4 * vnoise(p * 30.0))), 0.5, 140.0, pixel);
            albedo = mix(vec3<f32>(0.34, 0.25, 0.15), vec3<f32>(0.22, 0.15, 0.085), ring) * occlusion;
            albedo = mix(albedo, vec3<f32>(0.19, 0.18, 0.16), 0.6 * in.look.z);
            mossy = 0.6;
        }
        case ${S.rot}u: {
            albedo = vec3<f32>(0.075, 0.045, 0.025) * (0.75 + 0.5 * fine(vnoise(p * 25.0), 0.5, 25.0, pixel)) * occlusion;
            mossy = 0.5;
        }
        case ${S.cactus}u: {
            // A cactus: green with a waxy bloom, its areoles of pale spines in rows along its ribs; a crown of flowers on
            // some barrels' tops.
            let ribs = f32(2u + 2u * (in.code & 7u));
            let around = atan2(p.z, p.x) * ribs / 6.2831853;
            let onRib = 1.0 - smoothstep(0.08, 0.2, abs(fract(around) - 0.5) - 0.3);
            let areole = (1.0 - smoothstep(0.004, 0.008, abs(fract(p.y / 0.03) - 0.5) * 0.03)) * onRib;
            albedo = mix(vec3<f32>(0.07, 0.12, 0.06), vec3<f32>(0.13, 0.18, 0.10), vnoise(p * 6.0)) * occlusion;
            albedo = mix(albedo, vec3<f32>(0.45, 0.42, 0.33), fine(areole, 0.1, 33.0, pixel) * 0.8);
            let crown = smoothstep(0.8, 0.95, dot(N, in.up)) * smoothstep(0.75, 0.95, p.y / max(in.scale.y, 0.01)) * step(seed, 0.5);
            albedo = mix(albedo, mix(vec3<f32>(0.62, 0.45, 0.03), vec3<f32>(0.55, 0.10, 0.25), step(seed, 0.2)), crown * smoothstep(0.4, 0.6, vnoise(p * 40.0)));
            gloss = 0.4;
        }
        case ${S.clay}u: {
            // A termite mound's clay: red-brown earth, washed paler in streaks down its sides, grainy.
            let streak = vnoise(vec3<f32>(p.x * 14.0, p.y * 2.5, p.z * 14.0));
            let grain = fine(vnoise(p * 80.0), 0.5, 80.0, pixel);
            albedo = mix(vec3<f32>(0.15, 0.095, 0.06), vec3<f32>(0.25, 0.17, 0.11), 0.6 * streak + 0.4 * grain) * occlusion;
        }
        case ${S.needles}u: {
            // Wood ants' mound: needles and twigs, reddish brown, speckled.
            let speck = fine(vnoise(p * 110.0), 0.5, 110.0, pixel);
            albedo = mix(vec3<f32>(0.06, 0.035, 0.02), vec3<f32>(0.24, 0.15, 0.08), speck) * (0.7 + 0.6 * vnoise(p * 22.0)) * (0.85 + 0.3 * vnoise(p * 5.0)) * occlusion;
        }
        default: { gloss = 0.3; }
    }
    // Moss on the tops of stones, logs and stumps: as much as its instance carries, ragged at its edge.
    if (mossy > 0.0 && in.look.z > 0.0) {
        let edge = vnoise(p * 6.0 + seed * 19.0) - 0.5;
        let cover = in.look.z * mossy * smoothstep(0.2, 0.6, dot(N, in.up) + 0.6 * edge + 0.35 * (in.look.z - 0.5));
        let moss = mix(vec3<f32>(0.035, 0.05, 0.01), vec3<f32>(0.12, 0.14, 0.03), fine(vnoise(p * 40.0), 0.5, 40.0, pixel)) * occlusion;
        albedo = mix(albedo, moss, saturate(cover));
    }
    // Lit as the grass about it: sun and sky at its patch under the canopy, the ground's bounce below.
    let L = frame.sunDir.xyz;
    let up = frame.up.xyz;
    let facing = dot(N, up);
    let diffuse = max(dot(N, L), 0.0);
    var sheen = 0.0;
    if (gloss > 0.0) { sheen = pow(max(dot(N, normalize(L + V)), 0.0), 40.0) * 0.06 * gloss; }
    let lit = frame.sunColor.rgb * (diffuse * albedo + sheen) * in.look.x
        + albedo * (frame.ambient.rgb + frame.light.rgb * (0.55 + 0.45 * facing) * in.look.y + frame.bounce.rgb * (0.5 - 0.5 * facing));
    let night = albedo * vec3<f32>(mix(0.30, 0.06, frame.light.w));
    return vec4<f32>(max(lit, night), 1.0);
}
`;
}
