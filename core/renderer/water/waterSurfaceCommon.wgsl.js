// core/renderer/water/waterSurfaceCommon.wgsl.js
//
// WGSL shared by the near water surfaces: the lake sheets
// (nearWaterSurface.wgsl.js), the river field's pages (fieldWaterSurface.wgsl.js),
// the sea (seaSurface.wgsl.js) and whitewater (whitewaterSurface.wgsl.js,
// whitewaterProps.wgsl.js). The uniforms, bindings and vertex output they
// share (commonWgsl), their shading (shadeWgsl) and the river field lookup
// (fieldWaterLookupWgsl) live here so the surface modules do not import each
// other.

import { createWaterWgsl, WATER_WET_BED } from '../../world/water/waterWgsl.js';
import { RIVER_SECTION } from '../../world/hydrology/core/riverSection.js';
import { RIVER_FIELD } from '../../world/water/riverField.js';
import { createRiverFieldWgsl } from '../../world/water/riverField.wgsl.js';
import { getAerialPerspectiveWGSL } from '../atmosphere/shaders/aerialPerspectiveCommon.js';

export const NEAR_WATER_MAX_LAKES = 16;
export const NEAR_WATER_UNIFORM_FLOATS = 16 + 16 + 4 + 4 + 4 + NEAR_WATER_MAX_LAKES + 7 * 4;
export const NEAR_WATER_SAMPLER_BINDING = 17;
export const NEAR_WATER_TRANSMITTANCE_BINDING = 18;
export const NEAR_WATER_SCENE_DEPTH_BINDING = 19;
export const NEAR_WATER_U_WGSL = /* wgsl */`
struct NearWaterU {
    viewMatrix: mat4x4<f32>,
    projectionMatrix: mat4x4<f32>,
    origin: vec3<f32>, R: f32,           // planet centre, radius (m)
    cameraPos: vec3<f32>, extentM: f32,  // world; the grid's half-size (m)
    grid: vec4<f32>,                     // vertices per side, atmosphere on, unused, unused
    lakes: array<vec4<f32>, ${NEAR_WATER_MAX_LAKES / 4}>,   // lake table slot per instance
    // Lighting and atmosphere as the terrain shading has them.
    sunDir: vec3<f32>, sunIntensity: f32,
    sunColor: vec3<f32>, ambientIntensity: f32,
    ambientColor: vec3<f32>, atmoPlanetRadius: f32,
    rayleigh: vec3<f32>, mieScattering: f32,
    atmo: vec4<f32>,                     // atmosphere radius, scale heights (Rayleigh, Mie), Mie anisotropy
    fog: vec4<f32>,                      // fog colour, density (aerial perspective off)
    ap: vec4<f32>,                       // atmosphere sun intensity, fade start, fade end (m), unused
};
`;

export const NEAR_WATER_RASTER_WGSL = /* wgsl */`
// Permit hardware rejection of hidden banks while reserving half a metre
// of view depth for the fragment's continuous-surface correction. Only the
// comparison depth moves; all physical positions and shading stay unchanged.
fn nearWaterRasterPositionReserve(wp: vec3<f32>, reserve: f32) -> vec4<f32> {
    var pos = U.projectionMatrix * (U.viewMatrix * vec4<f32>(wp, 1.0));
    if (pos.w > 0.0) {
        pos.z = max(0.0, pos.z + U.projectionMatrix[3].z * reserve / max(pos.w - reserve, 0.01));
    }
    return pos;
}
fn nearWaterRasterPosition(wp: vec3<f32>) -> vec4<f32> {
    return nearWaterRasterPositionReserve(wp, ${RIVER_SECTION.surfaceDepthReserveM.toFixed(2)});
}
`;

export function commonWgsl({ segments = false } = {}) {
    return createWaterWgsl({ group: 1, segments }) + /* wgsl */`
${NEAR_WATER_U_WGSL}
@group(0) @binding(0) var<uniform> U: NearWaterU;
@group(1) @binding(${NEAR_WATER_SAMPLER_BINDING}) var nearWaterSampler: sampler;

struct NearWaterVOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) wp: vec3<f32>,
    @location(1) @interpolate(flat) lake: u32,
    @location(2) xy: vec2<f32>,
};

${NEAR_WATER_RASTER_WGSL}
`;
}

export const FIELD_WATER_GROUP = 3;
export const FIELD_WATER_BINDINGS = Object.freeze({ table: 0, texels: 1, params: 2, flow: 3 });


export function fieldWaterLookupWgsl() {
    return createRiverFieldWgsl({ group: FIELD_WATER_GROUP, b: FIELD_WATER_BINDINGS, page: RIVER_FIELD.page, apron: RIVER_FIELD.apron });
}

// Fragment shading shared by lakes and rivers, with distance handover
// and aerial perspective.
// Premultiplied colour, a = 0 where nothing is drawn.
export function shadeWgsl() {
    return getAerialPerspectiveWGSL() + /* wgsl */`
@group(1) @binding(${NEAR_WATER_TRANSMITTANCE_BINDING}) var transmittanceLUT: texture_2d<f32>;
@group(1) @binding(${NEAR_WATER_SCENE_DEPTH_BINDING}) var nearWaterSceneDepth: texture_depth_2d;

// Share of this fragment that is foam (whitewaterLook.wgsl.js).
var<private> nearWaterHardShore: f32 = 0.0;
// How full of air this water is, 0..1 (whitewaterLook.wgsl.js): fast water is not clear.
var<private> nearWaterAerated: f32 = 0.0;
// The body's light from the surface's slopes, around 1 (whitewaterLook.wgsl.js).
var<private> nearWaterRelief: f32 = 1.0;
// The bed's distance behind this point along the view ray when the opaque
// depth does not tell it (>= 0; fieldWaterSurface.wgsl.js: water over a
// coarse tile's triangle standing in the river).
var<private> nearWaterBedOverride: f32 = -1.0;
// Opaque depth converted to distance along the view ray, signed: + behind
// this point, - in front of it.
fn nearWaterFront(wp:vec3<f32>,pixel:vec2<f32>)->f32 {
    let dimensions=vec2<i32>(textureDimensions(nearWaterSceneDepth));
    let xy=clamp(vec2<i32>(pixel),vec2<i32>(0),dimensions-vec2<i32>(1));
    let depth=textureLoad(nearWaterSceneDepth,xy,0);
    let viewZ=(U.viewMatrix*vec4<f32>(wp,1.0)).z;
    let bedZ=-U.projectionMatrix[3].z/(depth+U.projectionMatrix[2].z);
    return (viewZ-bedZ)*length(U.cameraPos-wp)/max(-viewZ,.001);
}
// Opaque depth converted to distance behind this point along the view ray.
fn nearWaterBehind(wp:vec3<f32>,pixel:vec2<f32>)->f32 {
    if (nearWaterBedOverride >= 0.0) { return nearWaterBedOverride; }
    return max(nearWaterFront(wp,pixel),0.0);
}
// plane: the surface's normal for telling its top from its underside (the
// planet's up for lakes; a river's is tilted by its fall).
fn nearWaterShade(wp: vec3<f32>, pixel: vec2<f32>, plane: vec3<f32>) -> vec4<f32> {
    let dist = length(U.cameraPos - wp);
    let w = waterNearWeight(dist);
    if (w <= 0.0 || nearWaterBehind(wp,pixel)<=0.0) { return vec4<f32>(0.0); }
    let up = normalize(wp - U.origin);
    let L = normalize(U.sunDir);
    let sun = U.sunColor * U.sunIntensity;
    let sky = U.ambientColor * U.ambientIntensity;
    let s = waterSurfaceTerms(wp, up, U.cameraPos, L, sun, sky);

    return nearWaterCompose(wp, up, s, pixel, plane);
}

// Shared premultiplied surface/body and atmosphere treatment. Simulation
// supplies flow normals and foam but keeps the same lighting and handover.
fn nearWaterCompose(wp: vec3<f32>, up: vec3<f32>, s: vec4<f32>, pixel: vec2<f32>, plane: vec3<f32>) -> vec4<f32> {
    return nearWaterComposeAs(wp, up, s, pixel, plane, waterNearWeight(length(U.cameraPos - wp)), 0.0);
}

// The same with the share of the water this surface draws (w; the near meshes:
// their handover) and how opaque its body is (0 the bed shows through by its
// depth, 1 none: far water, where the terrain shading's body is opaque too).
fn nearWaterComposeAs(wp: vec3<f32>, up: vec3<f32>, s: vec4<f32>, pixel: vec2<f32>, plane: vec3<f32>, w: f32, opaque: f32) -> vec4<f32> {
    let dist = length(U.cameraPos - wp);
    let L = normalize(U.sunDir);
    let sun = U.sunColor * U.sunIntensity;
    let sky = U.ambientColor * U.ambientIntensity;

    // Reuse opaque depth in a read-only depth pass. No triangle searches,
    // colour copy or second terrain draw. Convert perspective depth to the
    // distance along this view ray, then attenuate over the submerged part.
    let dimensions = vec2<i32>(textureDimensions(nearWaterSceneDepth));
    let xy = clamp(vec2<i32>(pixel), vec2<i32>(0), dimensions - vec2<i32>(1));
    let depth = textureLoad(nearWaterSceneDepth, xy, 0);
    let viewZ = (U.viewMatrix * vec4<f32>(wp, 1.0)).z;
    let bedZ = -U.projectionMatrix[3].z / (depth + U.projectionMatrix[2].z);
    let rayScale = dist / max(-viewZ, 0.001);
    let behind = select(max((viewZ - bedZ) * rayScale, 0.0), nearWaterBedOverride, nearWaterBedOverride >= 0.0);
    let V = normalize(U.cameraPos - wp);
    // Seen from above the surface's plane: a river falling toward the camera
    // is above its eye height upstream, and by the planet's up alone its
    // water there was shaded as seen from below (no body): a line across the
    // river where it crosses the eye height (owner 2026-10-26, "stairs").
    // A ramp, well past edge-on: a hard test at zero turned whole mesh facets to
    // the underside wherever they leaned away, in straight-edged panels (owner
    // 2026-11-05). Only an eye clearly under the water sees its underside.
    let above = smoothstep(-0.35, -0.1, dot(V, plane));
    let path = behind * above;
    let extinction = dot(waterParams.absorption.rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
    // Through clear water each cross-wave of fast shallow flow, a step in depth,
    // drew a straight line against the bed.
    let transmission = exp(-path * extinction) * mix(1.0, ${WATER_WET_BED}, above) * (1.0 - 0.85 * nearWaterAerated) * (1.0 - opaque);
    // Continuous contact removes opaque depth-fighting speckles at grazing
    // shores. Foreground opaque geometry still completely hides the water.
    // Foam ends where it ends: faded like clear water it smeared over the bank.
    let contactDepth = behind * max(abs(dot(V, up)), 0.05);
    // And over a pixel and a half at least, by the ground's distance behind the surface
    // along the ray: seen low over a bank, those few centimetres of depth were a fraction
    // of a pixel, a hard stepped waterline that flickered as soon as the solver moved the
    // water (owner 2026-11-10, z-fighting along the waterline).
    let pixelM = 2.0 * dist / (U.projectionMatrix[1][1] * f32(dimensions.y));
    let edge = smoothstep(0.0, 1.5 * pixelM, behind);
    let contact = mix(smoothstep(0.0, waterParams.shoreSoftM, contactDepth), smoothstep(0.0, 0.05, contactDepth), nearWaterHardShore) * edge;
    let body = waterBodyLight(contactDepth, dist, up, L, sun, sky) * nearWaterRelief;
    let a = (1.0 - transmission * (1.0 - s.a)) * w * contact;
    let add = (body * (1.0 - transmission) * (1.0 - s.a) + s.rgb) * w * contact;

    // Aerial perspective (or fog), as the terrain shading applies it after
    // its water: colour T + inscatter. Over the framebuffer (already c T + S)
    // the surface adds add T + S a.
    var T = vec3<f32>(1.0);
    var S = vec3<f32>(0.0);
    if (U.grid.y > 0.5) {
        let b = smoothstep(U.ap.y, U.ap.z, dist);
        if (b > 0.001) {
            var ap = ap_computeSimple(
                transmittanceLUT, nearWaterSampler, wp, U.cameraPos, L, U.origin,
                U.atmoPlanetRadius, U.atmo.x, U.atmo.y, U.atmo.z, U.rayleigh, U.mieScattering, U.atmo.w, U.ap.x,
            );
            // Match the terrain's horizon transition: far shore water is
            // shaded there while deeper water is composed by this pass.
            ap.inscatter *= mix(0.2, 1.0, smoothstep(-0.10, 0.10, dot(up, L)));
            T = mix(vec3<f32>(1.0), ap.transmittance, b);
            S = ap.inscatter * b;
        }
    } else {
        let f = clamp(1.0 - exp(-dist * U.fog.w), 0.0, 1.0);
        T = vec3<f32>(1.0 - f);
        S = U.fog.rgb * f;
    }
    return vec4<f32>(add * T + S * a, a);
}
`;
}
