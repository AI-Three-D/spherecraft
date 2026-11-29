// Shading shared by the forest's draw passes and its labs: the packed tree vertex (trees/treeMesh.js), wind, bark,
// and the light on foliage and bark (sun with translucency, sky with the crown's baked occlusion, bounce).
// Lighting follows the terrain's (terrainPass.wgsl.js lightAt): sun, the ambient, a sky term from the sun's colour,
// and the land light's (sun, sky) visibility, so trees sit in the same light as the ground under them.

export const TREE_VERTEX_WGSL = /* wgsl */`
struct TreeVertexIn {
    @location(0) position: vec4<f32>,  // unorm16x4: box-relative xyz, branch phase
    @location(1) normal: vec4<f32>,    // snorm8x4
    @location(2) color: vec4<f32>,     // unorm8x4: albedo (sRGB-encoded), occlusion
    @location(3) params: vec4<f32>,    // unorm8x4: kind/3, sway, flutter, translucency (bark: style / 8)
    @location(4) uv: vec2<f32>,        // unorm16x2: around, metres / 64 along
};
struct TreeMeshBox { min: vec4<f32>, size: vec4<f32> };
`;

export const TREE_VERTEX_BUFFERS = Object.freeze([{
    arrayStride: 24,
    attributes: [
        { shaderLocation: 0, offset: 0, format: 'unorm16x4' },
        { shaderLocation: 1, offset: 8, format: 'snorm8x4' },
        { shaderLocation: 2, offset: 12, format: 'unorm8x4' },
        { shaderLocation: 3, offset: 16, format: 'unorm8x4' },
        { shaderLocation: 4, offset: 20, format: 'unorm16x2' },
    ],
}]);

/** Wind on a tree vertex. local: metres in the tree's frame (y up); returns the displacement in the tree's frame. */
export const TREE_WIND_WGSL = /* wgsl */`
// wind: (x, z) the wind's way in the tree's frame, strength 0..1 in w; time in seconds; gust 0..1 per tree.
fn treeWind(local: vec3<f32>, n: vec3<f32>, height: f32, sway: f32, flutter: f32, phase: f32, wind: vec4<f32>,
            time: f32, gust: f32, treePhase: f32) -> vec3<f32> {
    let dir = vec3<f32>(wind.x, 0.0, wind.y);
    let side = vec3<f32>(-wind.y, 0.0, wind.x);
    let s = wind.w * (0.55 + 0.45 * gust);
    let h = saturate(local.y / max(height, 1.0));
    // The trunk leans with the wind and rocks slowly.
    let rock = 0.65 + 0.35 * sin(time * 0.55 + treePhase * 6.283);
    var d = dir * (s * 0.012 * height * h * h * rock);
    // Branches sway on their own phase, a little across the wind too.
    let p = phase * 6.283 + treePhase * 3.1;
    d += (dir * sin(time * 1.6 + p) + side * 0.5 * sin(time * 1.25 + p * 1.7)) * (sway * s * 0.16);
    // Leaves flutter along their normals.
    let q = dot(local, vec3<f32>(3.1, 5.3, 7.7)) + phase * 41.0;
    d += n * (flutter * s * 0.035 * sin(time * 9.0 + q));
    return d;
}
`;

/** Bark patterns by style (species.js) and the foliage/bark light. Needs nothing bound. */
export const TREE_SHADE_WGSL = /* wgsl */`
fn fhash(p: vec2<f32>) -> f32 {
    var q = fract(p * vec2<f32>(0.1031, 0.1030));
    q += dot(q, q.yx + 33.33);
    return fract((q.x + q.y) * q.x);
}
fn fnoise(p: vec2<f32>) -> f32 {
    let i = floor(p); let f = fract(p); let w = f * f * (3.0 - 2.0 * f);
    return mix(mix(fhash(i), fhash(i + vec2<f32>(1.0, 0.0)), w.x), mix(fhash(i + vec2<f32>(0.0, 1.0)), fhash(i + vec2<f32>(1.0, 1.0)), w.x), w.y);
}
// Around wraps at 1, so a pattern repeats a whole number of times around a branch.
fn fnoiseWrap(u: f32, v: f32, cells: f32) -> f32 {
    let x = u * cells;
    let i = floor(x); let f = fract(x); let w = f * f * (3.0 - 2.0 * f);
    let y = floor(v); let g = fract(v); let wy = g * g * (3.0 - 2.0 * g);
    let i1 = i + 1.0 - cells * step(cells - 0.5, i);
    return mix(mix(fhash(vec2<f32>(i, y)), fhash(vec2<f32>(i1, y)), w), mix(fhash(vec2<f32>(i, y + 1.0)), fhash(vec2<f32>(i1, y + 1.0)), w), wy);
}
struct Bark { albedo: vec3<f32>, cavity: f32 };
// uv: (around 0..1, metres along). base: the vertex colour. height: metres above the root.
fn treeBark(style: u32, base: vec3<f32>, uv: vec2<f32>, height: f32) -> Bark {
    var a = base; var cav = 1.0;
    switch (style) {
        case 1u: { // birch: white, dark lenticels across, black fissures toward the base
            let lent = smoothstep(0.78, 0.86, fnoiseWrap(uv.x, uv.y * 9.0, 7.0)) * smoothstep(0.3, 0.7, fnoiseWrap(uv.x + 0.3, uv.y * 2.0, 3.0));
            let fis = smoothstep(0.45, 0.75, fnoiseWrap(uv.x, uv.y * 1.3, 9.0)) * (1.0 - smoothstep(0.5, 3.5, height));
            let blotch = smoothstep(0.7, 0.8, fnoiseWrap(uv.x + 0.6, uv.y * 0.9, 4.0)) * 0.6;
            a = mix(base, vec3<f32>(0.035, 0.032, 0.03), saturate(lent * 0.9 + fis + blotch * 0.7));
            cav = 1.0 - 0.4 * fis;
        }
        case 2u: { // beech: smooth grey, soft mottling and lichen
            let m = fnoiseWrap(uv.x, uv.y * 1.5, 5.0) * 0.6 + fnoiseWrap(uv.x, uv.y * 6.0, 13.0) * 0.4;
            a = base * (0.8 + 0.35 * m);
            a = mix(a, vec3<f32>(0.32, 0.36, 0.28), smoothstep(0.72, 0.85, fnoiseWrap(uv.x + 0.2, uv.y * 2.5, 6.0)) * 0.5);
        }
        case 3u: { // spruce: small scaly plates
            let p = fnoiseWrap(uv.x, uv.y * 6.0, 14.0);
            a = base * (0.65 + 0.6 * p);
            cav = 0.75 + 0.25 * smoothstep(0.25, 0.6, p);
        }
        case 4u: { // palm: faint, uneven leaf-scar rings, weathered grey patches
            let wob = uv.y / 0.22 + 0.35 * fnoiseWrap(uv.x, uv.y * 0.6, 3.0);
            let ring = smoothstep(0.0, 0.25, fract(wob)) * smoothstep(1.0, 0.6, fract(wob));
            a = base * (0.9 + 0.12 * ring) * (0.82 + 0.36 * fnoiseWrap(uv.x, uv.y * 1.6, 6.0));
            a = mix(a, vec3<f32>(0.16, 0.155, 0.14), smoothstep(0.6, 0.8, fnoiseWrap(uv.x + 0.4, uv.y * 0.5, 4.0)) * 0.45);
            cav = 0.88 + 0.12 * ring;
        }
        case 5u: { a = base * (0.8 + 0.3 * fnoiseWrap(uv.x, uv.y * 4.0, 5.0)); }
        case 6u: { // pine's upper bark: thin orange flakes
            let f = fnoiseWrap(uv.x, uv.y * 3.0, 8.0);
            a = base * (0.75 + 0.5 * f);
            a = mix(a, vec3<f32>(0.55, 0.32, 0.16), smoothstep(0.65, 0.8, f) * 0.6);
        }
        case 7u: { // tropical: smooth, pale, lichen blotches
            let l = fnoiseWrap(uv.x, uv.y * 1.2, 6.0);
            a = base * (0.85 + 0.25 * fnoiseWrap(uv.x, uv.y * 5.0, 11.0));
            a = mix(a, vec3<f32>(0.16, 0.16, 0.13), smoothstep(0.62, 0.78, l) * 0.35);
            a = mix(a, vec3<f32>(0.18, 0.24, 0.12), smoothstep(0.8, 0.9, fnoiseWrap(uv.x + 0.5, uv.y * 0.8, 4.0)) * 0.5 * (1.0 - smoothstep(0.0, 6.0, height)));
        }
        default: { // furrowed: long vertical ridges broken across
            let r = fnoiseWrap(uv.x, uv.y * 0.9, 11.0);
            let ridge = 1.0 - abs(r * 2.0 - 1.0);
            let breaks = fnoiseWrap(uv.x + 0.37, uv.y * 3.5, 11.0);
            cav = mix(0.35, 1.0, smoothstep(0.15, 0.6, ridge * (0.6 + 0.4 * breaks)));
            a = base * (0.7 + 0.45 * ridge);
            // Moss on the lowest metre.
            a = mix(a, vec3<f32>(0.06, 0.1, 0.03), (1.0 - smoothstep(0.0, 1.4, height)) * smoothstep(0.5, 0.75, fnoiseWrap(uv.x, uv.y * 4.0, 7.0)) * 0.7);
        }
    }
    return Bark(a, cav);
}

struct TreeLightIn {
    sunDir: vec3<f32>, sun: vec3<f32>, ambient: vec3<f32>, up: vec3<f32>,
    land: vec2<f32>,      // the land light's (sun, sky) visibility at the tree
    canopySky: f32,       // the sky left by the stand's canopy over this height (1 open)
};
// kind: 0 bark, 1 leaf, 2 needles, 3 frond. ao: the crown's own baked occlusion. shadow: cast sun visibility.
fn treeLight(albedo: vec3<f32>, n: vec3<f32>, kind: u32, ao: f32, thin: f32, toEye: vec3<f32>, shadow: f32, L: TreeLightIn) -> vec3<f32> {
    let sunUp = dot(L.up, L.sunDir);
    let day = smoothstep(-0.10, 0.20, sunUp);
    let ndl = dot(n, L.sunDir);
    let foliage = kind != 0u;
    // Foliage: bent normals, so a wrapped diffuse; the crown's depth (ao) also darkens its direct light.
    var direct = select(max(ndl, 0.0), max((ndl + 0.45) / 1.45, 0.0) * mix(0.45, 1.0, ao), foliage);
    let sunVis = shadow * L.land.x;
    // Light through the leaves when looking toward the sun, strongest at the crown's thin edges.
    let back = pow(saturate(dot(-toEye, L.sunDir)), 4.0);
    let through = select(0.0, thin * (0.05 + 0.35 * back) * saturate(-ndl * 0.7 + 0.3) * mix(0.25, 1.0, ao), foliage);
    let transTint = vec3<f32>(1.15, 1.35, 0.55);
    // A glossy cuticle: a faint, broad highlight.
    let hv = normalize(L.sunDir + toEye);
    let spec = select(0.0, pow(max(dot(n, hv), 0.0), 28.0) * 0.06, foliage) * max(ndl, 0.0);
    let skyTint = L.ambient / max(dot(L.ambient, vec3<f32>(0.333)), 1.0e-4);
    let overhead = 0.5 + 0.5 * dot(n, L.up);
    let sky = (L.ambient + dot(L.sun, vec3<f32>(0.333)) * 0.34 * day * mix(vec3<f32>(1.0), skyTint, 0.8) * overhead) * L.land.y;
    let occl = pow(ao, 1.4) * L.canopySky;
    let bounce = L.sun * max(sunUp, 0.0) * vec3<f32>(0.10, 0.095, 0.06) * (1.0 - overhead) * ao;
    let lit = L.sun * sunVis * (albedo * direct + albedo * transTint * through + vec3<f32>(spec))
            + albedo * (sky * occl + bounce);
    return max(lit, albedo * mix(0.25, 0.04, day) * occl);
}
`;
