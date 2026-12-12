// The forest's sun shadows for every receiver (terrain, grass, ground props, trees, the forest air): two cascades in
// one depth atlas (rect0, rect1 in its uv), camera-relative, snapped to their texels. The near cascade is drawn every
// frame; the far one every few frames (its matrix follows the camera in between). `nearShadowAt(rel)` is the ecology
// contract's near-shadow factor (ecologyField.wgsl.js): 1 outside the cascades, so the canopy's broad light applies.
export const FOREST_SHADOW_FLOATS = 48;

export function buildForestShadowWGSL({ frame, map, sampler }) {
    const at = ([g, b]) => `@group(${g}) @binding(${b})`;
    return /* wgsl */`
struct ForestShadowFrame {
    clip0: mat4x4<f32>, clip1: mat4x4<f32>,
    controls: vec4<f32>,  // strength (fades with the sun's height), bias near, bias far, texel size of the far cascade (m)
    extra: vec4<f32>,     // near cascade's half width (m), far's, far drawn this frame (1), unused
    rect0: vec4<f32>,     // the near cascade's place in the atlas (uv offset, uv scale)
    rect1: vec4<f32>,     // the far cascade's
};
${at(frame)} var<uniform> forestShadowFrame: ForestShadowFrame;
${at(map)} var forestShadowMap: texture_depth_2d;
${at(sampler)} var forestShadowSampler: sampler_comparison;
fn forestShadowCascade(clip: vec4<f32>, rect: vec4<f32>, bias: f32) -> vec2<f32> {
    let uv = vec2<f32>(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    let edge = max(abs(uv.x - 0.5), abs(uv.y - 0.5));
    if (edge >= 0.5 || clip.z <= 0.0 || clip.z >= 1.0) { return vec2<f32>(1.0, 0.0); }
    let texel = 1.0 / vec2<f32>(textureDimensions(forestShadowMap));
    let at = rect.xy + clamp(uv, vec2<f32>(0.002), vec2<f32>(0.998)) * rect.zw;
    var s = 0.0;
    for (var k = 0; k < 4; k++) {
        let o = vec2<f32>(f32(k & 1) - 0.5, f32(k >> 1) - 0.5) * texel;
        s += textureSampleCompareLevel(forestShadowMap, forestShadowSampler, at + o, clip.z - bias);
    }
    return vec2<f32>(s * 0.25, 1.0 - smoothstep(0.42, 0.495, edge));
}
fn nearShadowAt(rel: vec3<f32>) -> f32 {
    let strength = forestShadowFrame.controls.x;
    if (strength <= 0.0) { return 1.0; }
    let near = forestShadowCascade(forestShadowFrame.clip0 * vec4<f32>(rel, 1.0), forestShadowFrame.rect0, forestShadowFrame.controls.y);
    // Wholly inside the near cascade: it alone answers (the far one's four taps are skipped).
    if (near.y >= 1.0) { return mix(1.0, near.x, strength); }
    let far = forestShadowCascade(forestShadowFrame.clip1 * vec4<f32>(rel, 1.0), forestShadowFrame.rect1, forestShadowFrame.controls.z);
    let farLit = mix(1.0, far.x, far.y);
    let lit = mix(farLit, near.x, near.y);
    return mix(1.0, lit, strength);
}
// How much of a point's direct light the cascades answer for (0..1): where they hold every tree that can shade it, they
// replace the canopy's broad transmission rather than darken it again.
fn nearShadowCoverage(rel: vec3<f32>) -> f32 {
    let strength = select(0.0, 1.0, forestShadowFrame.controls.x > 0.0);
    let a = forestShadowFrame.clip0 * vec4<f32>(rel, 1.0);
    let b = forestShadowFrame.clip1 * vec4<f32>(rel, 1.0);
    let ea = max(abs(a.x), abs(a.y)); let eb = max(abs(b.x), abs(b.y));
    let ca = select(0.0, 1.0 - smoothstep(0.84, 0.99, ea), a.z > 0.0 && a.z < 1.0);
    let cb = select(0.0, 1.0 - smoothstep(0.84, 0.99, eb), b.z > 0.0 && b.z < 1.0);
    return strength * max(ca, cb);
}
// For the air: the far cascade (texels about half a metre: beams, not hairs), one hardware-filtered tap (the march's
// jitter spreads the rest).
fn forestShadowAir(rel: vec3<f32>) -> f32 {
    let strength = forestShadowFrame.controls.x;
    if (strength <= 0.0) { return 1.0; }
    let clip = forestShadowFrame.clip1 * vec4<f32>(rel, 1.0);
    let uv = vec2<f32>(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    if (any(abs(clip.xy) > vec2<f32>(0.995)) || clip.z <= 0.0 || clip.z >= 1.0) { return 1.0; }
    let at = forestShadowFrame.rect1.xy + uv * forestShadowFrame.rect1.zw;
    let v = textureSampleCompareLevel(forestShadowMap, forestShadowSampler, at, clip.z - forestShadowFrame.controls.z);
    return mix(1.0, v, strength);
}
// One tap, either cascade (for marching through the air).
fn forestShadowFast(rel: vec3<f32>) -> f32 {
    let strength = forestShadowFrame.controls.x;
    if (strength <= 0.0) { return 1.0; }
    var clip = forestShadowFrame.clip0 * vec4<f32>(rel, 1.0);
    var rect = forestShadowFrame.rect0; var bias = forestShadowFrame.controls.y;
    if (any(abs(clip.xy) > vec2<f32>(0.98))) { clip = forestShadowFrame.clip1 * vec4<f32>(rel, 1.0); rect = forestShadowFrame.rect1; bias = forestShadowFrame.controls.z; }
    if (any(abs(clip.xy) > vec2<f32>(1.0)) || clip.z <= 0.0 || clip.z >= 1.0) { return 1.0; }
    let uv = vec2<f32>(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    let v = textureSampleCompareLevel(forestShadowMap, forestShadowSampler, rect.xy + uv * rect.zw, clip.z - bias);
    return mix(1.0, v, strength);
}
`;
}
