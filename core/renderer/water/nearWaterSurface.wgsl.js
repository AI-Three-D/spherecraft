// core/renderer/water/nearWaterSurface.wgsl.js
//
// Surface of the lakes and rivers near the camera (NearWaterRenderer.js).
//
// Lakes: one grid, drawn once per lake (instance = lake): it sits around
// the camera in the lake's tangent plane (frame as waterWgsl.js WaterLake),
// finest at the camera (offset sign(g) g^2 extent for g in -1..1), clamped
// to the lake's patch so the rest collapses to nothing, at the lake's level
// on the sphere (same arithmetic as the terrain's vertices: origin + dir
// radius). Fragments where the lake's mask is below 0.5 are discarded (the
// terrain shading's coverage test); the terrain's depth hides the
// surface where the ground rises above the level, so the shoreline is where
// the flat water meets the ground.
//
// Rivers, and lakes inside the river field's pages: fieldWaterSurface.wgsl.js.
//
// Nearby water blends reflection and depth-dependent absorption over the
// terrain bed. Opaque scene depth supplies both shoreline contact and the
// distance travelled through the water.

import { RIVER_FIELD } from '../../world/water/riverField.js';
import { commonWgsl, fieldWaterLookupWgsl, shadeWgsl } from './waterSurfaceCommon.wgsl.js';
import { whitewaterLookWgsl } from './whitewaterLook.wgsl.js';
import { WHITE_FLAG_LOOK, WHITE_UNIFORMS_WGSL } from '../../world/water/whitewaterContract.wgsl.js';

// Height (m) a lake sheet's overlap under a field page's edge covers.
const FIELD_OVERLAP_M = 0.02;

// The frame the close surface is laid out in, shared with the river tiers: the
// pattern runs on across a page's edge (whitewaterLook.wgsl.js).
export const LAKE_WHITE_WGSL = /* wgsl */`
@group(2) @binding(0) var<uniform> W: WhiteU;
${WHITE_UNIFORMS_WGSL}
`;

export function buildNearWaterVertexShader() {
    return commonWgsl() + LAKE_WHITE_WGSL + /* wgsl */`
@vertex
fn main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> NearWaterVOut {
    let slot = u32(U.lakes[ii / 4u][ii % 4u] + 0.5);
    let lake = waterLakes[slot];
    // The camera in the lake's tangent plane.
    let camDir = normalize(U.cameraPos - U.origin);
    let k = max(dot(camDir, lake.c), 1.0e-6);
    let cam = vec2<f32>(dot(camDir, lake.e1), dot(camDir, lake.e2)) / k * U.R;
    let n = u32(U.grid.x);
    let g = vec2<f32>(f32(vi % n), f32(vi / n)) / f32(n - 1u) * 2.0 - 1.0;
    let lo = vec2<f32>(lake.x0, lake.y0);
    let size = vec2<f32>(lake.sizeX, lake.sizeY);
    let p = clamp(cam + sign(g) * g * g * U.extentM, lo, lo + size);
    let dir = normalize(lake.c + (lake.e1 * p.x + lake.e2 * p.y) / U.R);
    let wp = U.origin + dir * (U.R + lake.level);
    var o: NearWaterVOut;
    o.pos = nearWaterRasterPosition(wp);
    o.wp = wp;
    o.lake = slot;
    o.xy = whiteFrameXY(dir);
    return o;
}
`;
}

export function buildNearWaterFragmentShader() {
    return commonWgsl() + LAKE_WHITE_WGSL + shadeWgsl() + fieldWaterLookupWgsl() + whitewaterLookWgsl() + /* wgsl */`
@fragment
fn main(in: NearWaterVOut) -> @location(0) vec4<f32> {
    if(nearWaterBehind(in.wp,in.pos.xy)<=0.0) { return vec4<f32>(0.0); }
    let dir = normalize(in.wp - U.origin);
    // The river field's pages draw their water themselves (fieldWaterSurface.wgsl.js).
    // The sheet runs just under their edge: world positions round to a centimetre
    // or two out here, and between two meshes that opens a gap at grazing angles.
    let grazing = max(abs(dot(normalize(U.cameraPos - in.wp), dir)), 0.02);
    if(riverFieldHas(dir, min(${FIELD_OVERLAP_M.toFixed(3)} / grazing, 1.0) / ${RIVER_FIELD.texelM.toFixed(1)})) { return vec4<f32>(0.0); }
    let lake = waterLakes[in.lake];
    // The mask at the fragment's own direction, projected as waterLakeHitIn does.
    let kd = max(dot(dir, lake.c), 1.0e-6);
    let uv = (vec2<f32>(dot(dir, lake.e1), dot(dir, lake.e2)) / kd * waterParams.planetRadius - vec2<f32>(lake.x0, lake.y0))
        / vec2<f32>(lake.sizeX, lake.sizeY);
    let m = select(waterLakeMaskSample(lake,uv,nearWaterSampler),waterLakeMaskSampleSmooth(lake,uv,nearWaterSampler),lake.surfaceDepthRangeM<0.0);
    if (lake.surfaceDepthRangeM < 0.0) {
        // Signed-distance mask (lakeMaskSdf.js): the sheet ends half a solve
        // cell beyond the solved water, where the ground is at or above the
        // level, instead of over lower ground past a sill (floating edges).
        if (m * 255.0 - 128.0 <= lake.surfaceDepthRangeM) { return vec4<f32>(0.0); }
    } else if (m < select(0.5,63.5/255.0,lake.surfaceDepthRangeM>0.0)) { return vec4<f32>(0.0); }
    // Close water has the surface of the rivers; past lakeDetailM that comes to the distant one.
    var c: vec4<f32>;
    if ((W.flags & ${WHITE_FLAG_LOOK}u) != 0u && length(U.cameraPos - in.wp) < waterParams.lakeDetailM) {
        c = nearWaterCompose(in.wp, dir, whiteSurface(in.wp, dir, in.xy, vec2<f32>(0.0), 0.0, 0.0, in.pos.xy), in.pos.xy, dir);
    } else {
        c = nearWaterShade(in.wp, in.pos.xy, dir);
    }
    if (c.a <= 0.0) { return vec4<f32>(0.0); }
    // Water debug views 6 and 7 (waterWgsl.js applyWater): alpha 0 adds
    // the flat colour to what is below (premultiplied blending).
    if (waterParams.debugMode == 6u) { return vec4<f32>(0.0); }
    if (waterParams.debugMode == 7u) { return vec4<f32>(0.0, 0.0, WATER_OWNER_ON, 0.0); }
    return c;
}
`;
}
