// Shading shared by the forest's draw passes and its labs: the packed tree vertex (trees/treeMesh.js), wind, bark,
// and the light on foliage and bark (sun with translucency, sky with the crown's baked occlusion, bounce).
// Lighting follows the terrain's (terrainPass.wgsl.js lightAt): sun, the ambient, a sky term from the sun's colour,
// and the land light's (sun, sky) visibility, so trees sit in the same light as the ground under them.

export const TREE_VERTEX_WGSL = /* wgsl */`
struct TreeVertexIn {
    @location(0) position: vec4<f32>,  // unorm16x4: box-relative xyz, branch phase
    @location(1) normal: vec4<f32>,    // snorm8x4
    @location(2) color: vec4<f32>,     // unorm8x4: albedo (sRGB-encoded), occlusion
    @location(3) params: vec4<f32>,    // unorm8x4: kind/3, sway, flutter (bark: radius code), translucency (bark: style / 15)
    @location(4) uv: vec2<f32>,        // unorm16x2: around, metres / 64 along
};
struct TreeMeshBox { min: vec4<f32>, size: vec4<f32> };
// Bark vertices carry their style in params.w (style / BARK_STYLES; pine's has a fraction where its trunk turns to the
// upper bark) and, in place of a leaf's flutter, their branch's radius at its start (log2 of radius / 4 mm, 10 octaves).
const BARK_STYLES: f32 = 15.0;
fn barkStyleOf(params: vec4<f32>) -> f32 { return params.w * BARK_STYLES; }
fn barkRadiusOf(params: vec4<f32>) -> f32 { return 0.004 * exp2(params.z * 10.0); }
fn treeFlutterOf(params: vec4<f32>) -> f32 { return select(params.z, 0.0, params.x < 0.16); }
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

/**
 * Bark by style (species.js barkStyle) and the foliage/bark light. Needs nothing bound.
 *
 * Bark is a height field over the branch's surface in metres (around: u x circumference, along: metres from the
 * branch's start), built from cells that wrap around the branch (plates, scales, flakes) and the furrows between them.
 * treeBarkSurface gives its albedo, cavity (occlusion of the furrows) and slope (dH/dx around, dH/dy along, metres per
 * metre) for treeBarkNormal; detail fades to the pattern's mean colour as its cells shrink under ~3 pixels, so distant
 * trees and the impostors (baked with a large footprint) wear the same mean.
 */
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
// Value noise with its gradient (value, d/dx, d/dy); x wraps at period (a whole number of lattice cells).
fn fnoiseD(p: vec2<f32>, period: f32) -> vec3<f32> {
    let i = floor(p); let f = p - i;
    let w = f * f * (3.0 - 2.0 * f); let dw = 6.0 * f * (1.0 - f);
    let x0 = i.x - period * floor(i.x / period);
    let x1 = select(x0 + 1.0, 0.0, x0 + 1.0 >= period);
    let a = fhash(vec2<f32>(x0, i.y)); let b = fhash(vec2<f32>(x1, i.y));
    let c = fhash(vec2<f32>(x0, i.y + 1.0)); let d = fhash(vec2<f32>(x1, i.y + 1.0));
    let k1 = b - a; let k2 = c - a; let k3 = a - b - c + d;
    return vec3<f32>(a + k1 * w.x + k2 * w.y + k3 * w.x * w.y, dw.x * (k1 + k3 * w.y), dw.y * (k2 + k3 * w.x));
}
fn barkWrapCells(circumference: f32, size: f32) -> f32 { return max(3.0, round(circumference / size)); }

// Cells on a branch: p.x around in cells (wraps at 'around', a whole number), p.y along. Of the nearest cell: e, the
// distance to its border with the next nearest (cell units; its gradient is -n), g the vector to its seed, id a hash.
struct BarkCell { e: f32, n: vec2<f32>, g: vec2<f32>, id: f32 };
fn barkCell(p: vec2<f32>, around: f32, jitter: f32) -> BarkCell {
    let i = floor(p); let f = p - i;
    var d1 = 9.0; var d2 = 9.0; var g1 = vec2<f32>(0.0); var g2 = vec2<f32>(0.0); var id = 0.0;
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            let o = vec2<f32>(f32(x), f32(y));
            var c = i + o;
            c.x -= around * floor(c.x / around);
            let h = vec2<f32>(fhash(c), fhash(c + vec2<f32>(19.19, 7.31)));
            let g = o + 0.5 + (h - 0.5) * jitter - f;
            let dd = dot(g, g);
            if (dd < d1) { d2 = d1; g2 = g1; d1 = dd; g1 = g; id = fhash(c + vec2<f32>(3.7, 11.1)); }
            else if (dd < d2) { d2 = dd; g2 = g; }
        }
    }
    let dir = normalize(g2 - g1 + vec2<f32>(1e-6, 0.0));
    return BarkCell(dot((g1 + g2) * 0.5, dir), dir, g1, id);
}
// The border distance of a cell in metres (cells sx by sy metres) and its gradient in metres.
struct BarkEdge { e: f32, grad: vec2<f32> };
fn barkEdge(c: BarkCell, sx: f32, sy: f32) -> BarkEdge {
    let m = c.n / vec2<f32>(sx, sy);
    let l = max(length(m), 1e-6);
    return BarkEdge(c.e / l, -m / l);
}
// A furrow's profile across: 0 at its floor, 1 on the plate, width w (metres); returns (height, d height / d e).
fn barkGroove(e: f32, w: f32) -> vec2<f32> {
    let t = saturate(e / w);
    return vec2<f32>(t * t * (3.0 - 2.0 * t), select(0.0, 6.0 * t * (1.0 - t) / w, e < w));
}

// Bark cells cw by ch metres (wrapped around a circumference C), warped across by 'warp' cells along the trunk. e: the
// distance to the cell's border in metres, grad: its gradient (metres per metre).
struct BarkCells { e: f32, grad: vec2<f32>, id: f32, p: vec2<f32>, A: f32, sx: f32, sy: f32, half: f32 };
fn barkCells(uv: vec2<f32>, C: f32, cw: f32, ch: f32, jitter: f32, warp: f32) -> BarkCells {
    let A = barkWrapCells(C, cw); let sx = C / A;
    var p = vec2<f32>(uv.x * A, uv.y / ch);
    p.x += (fnoiseWrap(uv.x, uv.y / (ch * 3.0), max(3.0, round(A / 4.0))) - 0.5) * warp;
    // A fine warp of a few centimetres bends the borders (their gradients ignore it: a small error).
    let fx = fnoiseD(p * vec2<f32>(3.0, 5.0), A * 3.0).x; let fy = fnoiseD(p * vec2<f32>(3.0, 5.0) + vec2<f32>(0.0, 17.3), A * 3.0).x;
    p += (vec2<f32>(fx, fy) - 0.5) * vec2<f32>(0.45, 0.25);
    let cl = barkCell(p, A, jitter);
    let ed = barkEdge(cl, sx, ch);
    return BarkCells(ed.e, ed.grad, cl.id, p, A, sx, ch, 0.5 * min(sx, ch));
}
// A profile rising from 0 to 1 over e in [e0, e0 + w] (smoothstep); returns (value, d value / d e).
fn barkRise(e: f32, e0: f32, w: f32) -> vec2<f32> {
    let t = saturate((e - e0) / w);
    return vec2<f32>(t * t * (3.0 - 2.0 * t), select(0.0, 6.0 * t * (1.0 - t) / w, e > e0 && e < e0 + w));
}
struct BarkD { a: vec3<f32>, cav: f32, slope: vec2<f32> };
// Pine's lower trunk: long plates (cells three to four times taller than wide, wandering) split by wide, deep fissures
// along the trunk and only narrow cracks across it (the bark splits as the trunk widens); the plates' faces flake in
// layers (small steps), grey-brown and weathered paler on their crests, the fissures red-brown inside; grey-green lichen
// low on one side.
fn barkPineLower(uv: vec2<f32>, C: f32, base: vec3<f32>, grey: vec3<f32>, height: f32, pix: f32) -> BarkD {
    let ce = barkCells(uv, C, 0.095, 0.34, 0.95, 1.6);
    // Fissure width by its direction: a border running up the trunk (its normal across) is wide, one across it narrow.
    let alongTrunk = ce.grad.x * ce.grad.x;
    let fw = mix(0.004, 0.024 + 0.012 * fhash(vec2<f32>(ce.id * 91.0, 3.0)), alongTrunk);
    // Jagged plate edges (the fissure's border wanders by a few millimetres), steep walls.
    let jag = (fnoiseWrap(uv.x, uv.y / 0.012, ce.A * 9.0) - 0.5) * 0.006;
    let wall = barkRise(ce.e + jag, fw * 0.45, fw * 0.45);
    let rf = vec2<f32>(2.5, 5.0);
    let rn = fnoiseD(ce.p * rf, ce.A * rf.x);
    // Layers: the noise in quarter steps, each step's edge a short rise.
    let v = rn.x * 4.0 + ce.id * 3.0;
    let fv = fract(v);
    let t = saturate((fv - 0.78) / 0.22);
    let stepUp = t * t * (3.0 - 2.0 * t);
    let dstep = select(0.0, 6.0 * t * (1.0 - t) / 0.22, fv > 0.78);
    let layer = (floor(v) + stepUp) * 0.25;
    let crest = smoothstep(fw * 1.2, fw * 1.2 + 0.03, ce.e);
    let h = wall.x * (0.75 + 0.25 * fract(layer));
    let dl = 0.25 * dstep * vec2<f32>(rn.y * rf.x / ce.sx, rn.z * rf.y / ce.sy);
    let depth = mix(0.006, 0.024, alongTrunk) * (0.8 + 0.4 * ce.id);
    let slope = depth * wall.y * ce.grad + 0.006 * wall.x * dl;
    let tone = fract(floor(v) * 0.37 + ce.id);
    // Grey-brown scales, the vertex colour's warmth kept a little; paler on the crests; some shed to red-brown.
    var plate = mix(base, vec3<f32>(dot(base, vec3<f32>(0.33))) * vec3<f32>(1.0, 0.95, 0.9), 0.68) * (0.95 + 0.3 * (tone - 0.5)) * (0.9 + 0.2 * stepUp);
    plate = mix(plate, plate * 1.2 + vec3<f32>(0.006), 0.35 * (1.0 - crest) * wall.x);
    plate = mix(plate, vec3<f32>(0.14, 0.075, 0.045), smoothstep(0.7, 0.92, tone) * 0.4);
    let fissure = vec3<f32>(0.034, 0.018, 0.012);
    var a = mix(fissure, plate, smoothstep(0.0, 0.9, wall.x));
    // Up close: each plate breaks into flakes (cells 3 x 5 cm) split by thin dark cracks, each flake tilted its own way
    // (a faceted, crumbly face, not a smooth one), some shed to the red-brown beneath; a fine rough grain over all.
    let kf = saturate((0.012 / max(pix, 1e-5) - 2.0) / 3.0);
    var slopeFine = vec2<f32>(0.0);
    if (kf > 0.0) {
        let fl = barkCells(uv, C, 0.03, 0.05, 1.0, 0.7);
        let crack = (1.0 - smoothstep(0.0, 0.0016, fl.e)) * wall.x;
        let tilt = vec2<f32>(fhash(vec2<f32>(fl.id * 13.0, 1.0)), fhash(vec2<f32>(fl.id * 29.0, 2.0))) - 0.5;
        let shed = smoothstep(0.82, 0.95, fhash(vec2<f32>(fl.id * 41.0, 3.0)));
        let f2 = fnoiseD(ce.p * vec2<f32>(22.0, 30.0), ce.A * 22.0);
        a *= 1.0 + kf * (0.28 * (fhash(vec2<f32>(fl.id * 7.0, 4.0)) - 0.5) + 0.2 * (f2.x - 0.5) - 0.6 * crack);
        a = mix(a, vec3<f32>(0.17, 0.075, 0.04), kf * shed * wall.x * 0.7);
        slopeFine = kf * wall.x * (0.55 * tilt + 0.0025 * crack * fl.grad / 0.0016 * 0.3
            + 0.0012 * vec2<f32>(f2.y * 22.0 / ce.sx, f2.z * 30.0 / ce.sy));
    }
    // Lichen: patches on one side of the trunk, on the plates.
    let lich = smoothstep(0.55, 0.75, fnoiseWrap(uv.x, uv.y / 0.6, 4.0) * 0.6 + fnoiseWrap(uv.x + 0.3, uv.y / 0.15, 9.0) * 0.4)
        * smoothstep(0.25, 0.0, abs(fract(uv.x + 0.15) - 0.5) - 0.1) * wall.x * (1.0 - smoothstep(1.5, 5.0, height));
    a = mix(a, vec3<f32>(0.22, 0.225, 0.19), lich * 0.4);
    return BarkD(a, mix(0.28, 1.0, h), slope + slopeFine);
}
// Pine's upper trunk: thin papery flakes, orange to pale, their edges a little darker and lifting.
fn barkPineUpper(uv: vec2<f32>, C: f32, base: vec3<f32>, pix: f32) -> BarkD {
    // Thin papery flakes, wider than tall (the bark peels across the trunk), their edges curling up pale; a fine paper
    // grain over them. No dark outlines: the flakes overlap, their edges catch the light.
    let A = barkWrapCells(C, 0.07); let sx = C / A; let ch = 0.028;
    let p = vec2<f32>(uv.x * A + (fnoiseWrap(uv.x, uv.y / 0.3, 5.0) - 0.5) * 0.8, uv.y / ch);
    let cl = barkCell(p, A, 0.95);
    let ed = barkEdge(cl, sx, ch);
    let lip = 1.0 - smoothstep(0.0, 0.004, ed.e);
    let kf = saturate((0.006 / max(pix, 1e-5) - 2.0) / 3.0);
    let grain = fnoiseD(p * vec2<f32>(5.0, 2.0), A * 5.0);
    var a = base * mix(vec3<f32>(0.88, 0.9, 0.95), vec3<f32>(1.15, 1.08, 1.0), cl.id) * (1.0 + 0.12 * kf * (grain.x - 0.5));
    a = mix(a, a * 1.35 + vec3<f32>(0.02, 0.015, 0.01), lip * 0.5);
    a = mix(a, vec3<f32>(0.32, 0.27, 0.22), smoothstep(0.85, 0.97, cl.id) * 0.5);
    let slope = 0.0025 * (-lip * 1.5) * ed.grad / 0.004 * 0.004 + 0.0006 * kf * vec2<f32>(grain.y * 5.0 / sx, grain.z * 2.0 / ch);
    return BarkD(a, mix(1.0, 0.85, lip), slope);
}
// A thin branch's bark (any style, under about 6 cm): no plates or cells at that size, a fine bark grain along it, and
// the style's colour.
fn barkThin(uv: vec2<f32>, C: f32, base: vec3<f32>, pix: f32) -> BarkD {
    let A = barkWrapCells(C, 0.012);
    let n = fnoiseD(vec2<f32>(uv.x * A, uv.y / 0.035), A);
    let kf = saturate((0.004 / max(pix, 1e-5) - 2.0) / 3.0);
    return BarkD(base * (0.92 + 0.16 * kf * (n.x - 0.5)), 1.0, 0.0008 * kf * vec2<f32>(n.y * A / C, n.z / 0.035));
}
struct Bark { albedo: vec3<f32>, cavity: f32 };
struct BarkSurface { albedo: vec3<f32>, cavity: f32, slope: vec2<f32> };
// uv: (around 0..1, metres along). base: the vertex colour (linear). height: metres above the root. radius: the
// branch's radius at its start (metres). pix: metres a pixel spans there.
fn treeBarkSurface(styleF: f32, base: vec3<f32>, uv: vec2<f32>, height: f32, radius: f32, pix: f32) -> BarkSurface {
    // A style's code is whole, except pine's (8) from where its trunk turns to the upper bark: 8 + 0.9 x that share.
    let style = u32(floor(styleF + 0.03));
    let upper = saturate((styleF - 8.0) / 0.9);
    let C = 6.2832 * max(radius, 0.008);
    let grey = vec3<f32>(dot(base, vec3<f32>(0.3, 0.45, 0.25)));
    var meanA = base; var meanC = 1.0; var size = 0.1;
    switch (style) {
        case 0u: { meanA = base * 0.8; meanC = 0.78; size = 0.07; }
        case 1u: { meanA = base * 0.86; meanC = 0.95; size = 0.07; }
        case 2u: { meanA = base; size = 0.2; }
        case 3u: { meanA = base * 0.88; meanC = 0.88; size = 0.032; }
        case 4u: { meanA = base * 0.95; meanC = 0.94; size = 0.2; }
        case 5u: { meanA = base * 0.95; meanC = 0.92; size = 0.03; }
        case 6u: { meanA = base * 0.95; meanC = 0.96; size = 0.06; }
        case 9u: { meanA = base * 0.95; meanC = 0.94; size = 0.06; }
        case 10u: { meanA = base * 0.88; meanC = 0.85; size = 0.05; }
        case 8u: { meanA = mix(base * 0.85, vec3<f32>(dot(base, vec3<f32>(0.33))) * vec3<f32>(0.92, 0.85, 0.78), 0.55 * (1.0 - upper)); meanA = mix(meanA, base * 0.95, upper); meanC = mix(0.78, 0.96, upper); size = mix(0.14, 0.06, upper); }
        default: { meanA = base * 0.95; size = 0.12; }
    }
    // Moss at the foot of furrowed trunks.
    let foot = (1.0 - smoothstep(0.1, 1.3, height)) * smoothstep(0.45, 0.75, fnoiseWrap(uv.x, uv.y * 3.0, 7.0));
    let moss = vec3<f32>(0.045, 0.075, 0.022);
    var o = BarkSurface(meanA, meanC, vec2<f32>(0.0));
    if (style == 0u || style == 8u) { o.albedo = mix(meanA, moss, foot * 0.6); }
    // Full detail where a pattern cell spans 8 pixels or more, its mean under 3 (fissures a pixel wide alias).
    let k = saturate((size / max(pix, 1e-5) - 3.0) / 5.0);
    if (k <= 0.0) { return o; }
    // Thin branches of the plated and scaly styles: a fine grain, not cells (a cell as big as the branch read as snake
    // skin).
    if (radius < 0.06 && (style == 3u || style == 6u || style == 8u || style == 0u)) {
        let t = barkThin(uv, C, select(base, base * 0.95, style == 6u), pix);
        return BarkSurface(t.a, t.cav, t.slope);
    }
    var a = base; var cav = 1.0; var slope = vec2<f32>(0.0);
    switch (style) {
        case 0u: {
            // Oak: a net of ridges along the borders of tall cells (five times taller than wide, warped), around deep
            // lens-shaped pits; the ridges interlace and break across where cells meet end to end.
            let ce = barkCells(uv, C, 0.07, 0.34, 1.0, 1.5);
            let top = 0.005 + 0.006 * ce.id;
            let r = barkRise(ce.e, top, 0.011 + 0.006 * fhash(vec2<f32>(ce.id * 71.0, 1.0)));
            let h = 1.0 - r.x;                 // 1 on a ridge, 0 in a pit
            // Rough, fibrous ridge faces: a lumpy octave and fine fibres along the grain.
            let rf = vec2<f32>(5.0, 9.0);
            let rn = fnoiseD(ce.p * rf, ce.A * rf.x);
            let ff = vec2<f32>(14.0, 6.0);
            let fib = fnoiseD(ce.p * ff + vec2<f32>(0.0, 7.7), ce.A * ff.x);
            let rough = 0.25 * (0.4 + 0.6 * h);
            let depth = 0.028 * (0.8 + 0.4 * ce.id);
            slope = depth * (-r.y * ce.grad + rough * vec2<f32>(rn.y * rf.x / ce.sx, rn.z * rf.y / ce.sy)
                             + 0.12 * h * vec2<f32>(fib.y * ff.x / ce.sx, fib.z * ff.y / ce.sy));
            let pit = base * vec3<f32>(0.46, 0.4, 0.36) * (0.8 + 0.4 * rn.x);
            var ridge = base * (1.0 + 0.45 * (rn.x - 0.5) + 0.25 * (fib.x - 0.5) + 0.3 * (ce.id - 0.5));
            ridge = mix(ridge, grey * vec3<f32>(1.04, 1.02, 1.0), 0.2 * smoothstep(0.75, 1.0, h));
            ridge = mix(ridge, vec3<f32>(0.2, 0.23, 0.17), smoothstep(0.93, 0.98, fhash(vec2<f32>(ce.id * 37.0, 5.0))) * 0.5);
            a = mix(pit, ridge, smoothstep(0.0, 0.7, h));
            a = mix(a, moss, foot * (1.0 - h) * 0.8 + foot * 0.3);
            cav = mix(0.45, 1.0, h);
        }
        case 8u: {
            // Pine: thick plates low on the trunk; higher up, thin orange flakes break through in patches.
            var d = BarkD(base, 1.0, vec2<f32>(0.0));
            if (upper < 1.0) { d = barkPineLower(uv, C, base, grey, height, pix); }
            if (upper > 0.0) {
                let u = barkPineUpper(uv, C, base, pix);
                let patchy = fnoiseWrap(uv.x, uv.y / 0.35, max(3.0, round(C / 0.12))) * 0.6 + fnoiseWrap(uv.x + 0.3, uv.y / 0.12, max(3.0, round(C / 0.05))) * 0.4;
                let m = smoothstep(0.42, 0.58, upper * 1.25 - 0.12 + 0.6 * (patchy - 0.5));
                d = BarkD(mix(d.a, u.a, m), mix(d.cav, u.cav, m), mix(d.slope, u.slope, m));
            }
            a = mix(d.a, moss, foot * (1.0 - d.cav) * 0.9 + foot * 0.3);
            cav = d.cav; slope = d.slope;
        }
        case 1u: {
            // Birch: chalky white with a faint cream and grey cast, peeling in thin horizontal bands; scattered dark
            // lenticels across it, mostly short, a few long; dark "eyes" where branches were shed (a chevron over a
            // scar); the black fissured bark of the foot climbing higher on some trees in ragged tongues.
            let A = barkWrapCells(C, 0.09); let sx = C / A; let ch = 0.055;
            let cl = barkCell(vec2<f32>(uv.x * A, uv.y / ch), A, 0.85);
            let gm = cl.g * vec2<f32>(sx, ch);
            let lenShare = pow(fract(cl.id * 7.13), 2.2);
            let len = sx * (0.1 + 0.55 * lenShare);
            let thick = 0.0012 + 0.0022 * lenShare;
            let dash = (1.0 - smoothstep(thick, thick * 1.8, abs(gm.y))) * (1.0 - smoothstep(len * 0.6, len, abs(gm.x))) * step(0.3, cl.id);
            let band = fnoiseWrap(uv.x, uv.y / 0.045, max(3.0, round(A / 2.0)));
            let grey = fnoiseWrap(uv.x + 0.4, uv.y / 0.5, max(3.0, round(A / 3.0))) * 0.6 + fnoiseWrap(uv.x, uv.y / 0.12, A) * 0.4;
            a = base * (0.86 + 0.12 * band) * mix(vec3<f32>(1.0), vec3<f32>(1.03, 0.97, 0.91), smoothstep(0.55, 0.9, band));
            // Grey, weathered patches and a faint green algae cast on one side.
            a = mix(a, base * vec3<f32>(0.55, 0.55, 0.53), smoothstep(0.5, 0.8, grey) * 0.6);
            a = mix(a, base * vec3<f32>(0.62, 0.68, 0.55), smoothstep(0.3, 0.0, abs(fract(uv.x + 0.6) - 0.5) - 0.15) * 0.35);
            a = mix(a, vec3<f32>(0.045, 0.038, 0.034), dash * 0.92);
            slope = vec2<f32>(0.0, -0.0015 * dash * sign(gm.y) / thick);
            // Branch scars: on a few large cells, a dark chevron over a dark knot.
            let E = barkWrapCells(C, 0.3);
            let ec = barkCell(vec2<f32>(uv.x * E, uv.y / 0.6), E, 0.7);
            let em = ec.g * vec2<f32>(C / E, 0.6);
            let eye = step(0.82, ec.id) * step(1.2, height);
            let chev = (1.0 - smoothstep(0.008, 0.016, abs(em.y - abs(em.x) * 0.5 + 0.02))) * (1.0 - smoothstep(0.05, 0.1, abs(em.x)));
            let knot = 1.0 - smoothstep(0.012, 0.022, length(em * vec2<f32>(1.0, 1.4)));
            a = mix(a, vec3<f32>(0.03, 0.027, 0.025), eye * max(chev, knot) * 0.9);
            // The black base: a fine net of dark ridges about pits, rising in tongues.
            let reach = 0.8 + 3.0 * fnoiseWrap(uv.x, 0.3, 3.0);
            let black = 1.0 - smoothstep(reach - 0.5, reach + 0.5, height + 0.9 * (fnoiseWrap(uv.x, uv.y / 0.4, 7.0) - 0.5));
            if (black > 0.0) {
                let ce = barkCells(uv, C, 0.04, 0.16, 1.0, 1.3);
                let r = barkRise(ce.e, 0.003, 0.01);
                let h = 1.0 - r.x;
                let dark = mix(vec3<f32>(0.012, 0.011, 0.01), vec3<f32>(0.085, 0.08, 0.075) * (0.8 + 0.4 * ce.id), h);
                a = mix(a, dark, black);
                slope = mix(slope, -0.022 * r.y * ce.grad, black);
                cav = mix(1.0, mix(0.3, 1.0, h), black);
            }
            cav *= 1.0 - 0.3 * dash;
        }
        case 2u: {
            // Beech: smooth grey, soft mottling, faint wrinkles across, lichen.
            let A = barkWrapCells(C, 0.15);
            let m = fnoiseD(vec2<f32>(uv.x * A, uv.y / 0.15), A);
            let m2 = fnoiseWrap(uv.x, uv.y / 0.04, A * 4.0);
            a = base * (0.82 + 0.3 * m.x + 0.12 * (m2 - 0.5));
            // Lichen: round crusts of varied size (cells' seeds), their rims frayed by fine noise.
            let L = barkWrapCells(C, 0.16);
            let lc = barkCell(vec2<f32>(uv.x * L, uv.y / 0.16), L, 0.9);
            let fray = fnoiseWrap(uv.x, uv.y / 0.012, A * 10.0) * 0.6 + fnoiseWrap(uv.x + 0.4, uv.y / 0.03, A * 4.0) * 0.4;
            let ld = length(lc.g * vec2<f32>(C / L, 0.16)) + 0.03 * (fray - 0.5);
            let r0 = 0.012 + 0.055 * fract(lc.id * 7.31);
            let spot = (1.0 - smoothstep(r0, r0 + 0.01, ld)) * step(0.7, lc.id);
            a = mix(a, select(vec3<f32>(0.3, 0.33, 0.26), vec3<f32>(0.4, 0.4, 0.37), lc.id > 0.88), spot * 0.3);
            let wr = fnoiseD(vec2<f32>(uv.x * A * 0.5, uv.y / 0.012), A * 0.5);
            slope = 0.004 * vec2<f32>(m.y * A / C, m.z / 0.15) + 0.0004 * vec2<f32>(0.0, wr.z / 0.012) * smoothstep(0.55, 0.8, m.x);
        }
        case 3u: {
            // Spruce: thin, rounded scales 2-4 cm, grey, a few shed to the pinkish brown beneath; their edges lift here
            // and there (a dark line only where one lifts, faint elsewhere); a fine roughness; moss and lichen low down.
            let A = barkWrapCells(C, 0.04); let sx = C / A; let ch = 0.032;
            var p = vec2<f32>(uv.x * A, uv.y / ch);
            p += (vec2<f32>(fnoiseWrap(uv.x, uv.y / 0.09, A * 0.5), fnoiseWrap(uv.x + 0.37, uv.y / 0.09, A * 0.5)) - 0.5) * 0.7;
            let cl = barkCell(p, A, 1.0);
            let ed = barkEdge(cl, sx, ch);
            // A scale's lower edge lifts and shades the one below it; its other edges lie flat (faint).
            let lower = saturate(-cl.n.y * 1.6);
            let lifted = smoothstep(0.2, 0.8, fhash(vec2<f32>(cl.id * 57.0, 2.0))) * lower;
            let gr = barkGroove(ed.e, mix(0.0008, 0.003, lifted));
            let kf = saturate((0.006 / max(pix, 1e-5) - 2.0) / 3.0);
            let fine = fnoiseD(p * vec2<f32>(4.0, 4.0), A * 4.0);
            var tone = base * (0.9 + 0.45 * (cl.id - 0.5) + 0.2 * kf * (fine.x - 0.5));
            tone = mix(tone, vec3<f32>(0.2, 0.13, 0.11), smoothstep(0.88, 0.97, cl.id) * 0.6);
            a = mix(tone * mix(0.9, 0.35, lifted), tone, gr.x);
            let tilt = vec2<f32>(fhash(vec2<f32>(cl.id * 13.0, 1.0)), fhash(vec2<f32>(cl.id * 29.0, 2.0))) - 0.5;
            slope = 0.003 * gr.y * mix(0.3, 1.0, lifted) * ed.grad + kf * (0.35 * tilt + 0.0009 * vec2<f32>(fine.y * 4.0 / sx, fine.z * 4.0 / ch));
            cav = mix(mix(0.9, 0.5, lifted), 1.0, gr.x);
            // Moss at the foot, grey-green lichen patches above it.
            a = mix(a, moss * 1.2, foot * 0.8);
            let lich = smoothstep(0.62, 0.75, fnoiseWrap(uv.x, uv.y / 0.5, 5.0) * 0.6 + fnoiseWrap(uv.x + 0.2, uv.y / 0.12, 11.0) * 0.4);
            a = mix(a, vec3<f32>(0.24, 0.26, 0.21), lich * 0.45 * (1.0 - smoothstep(2.0, 8.0, height)));
        }
        case 4u: {
            // Palm: uneven leaf-scar rings, weathered grey patches.
            let wob = uv.y / 0.22 + 0.35 * fnoiseWrap(uv.x, uv.y * 0.6, 3.0);
            let f = fract(wob);
            let ring = smoothstep(0.0, 0.25, f) * smoothstep(1.0, 0.6, f);
            let dring = (select(0.0, 6.0 * (f / 0.25) * (1.0 - f / 0.25) / 0.25, f < 0.25) - select(0.0, 6.0 * ((1.0 - f) / 0.4) * (1.0 - (1.0 - f) / 0.4) / 0.4, f > 0.6)) / 0.22;
            a = base * (0.85 + 0.2 * ring) * (0.82 + 0.36 * fnoiseWrap(uv.x, uv.y * 1.6, 6.0));
            a = mix(a, vec3<f32>(0.16, 0.155, 0.14), smoothstep(0.6, 0.8, fnoiseWrap(uv.x + 0.4, uv.y * 0.5, 4.0)) * 0.45);
            cav = 0.8 + 0.2 * ring;
            slope = vec2<f32>(0.0, 0.008 * dring);
        }
        case 5u: {
            // Dead wood: grey, long cracks along the grain, fibrous.
            let A = barkWrapCells(C, 0.025); let sx = C / A;
            let cl = barkCell(vec2<f32>(uv.x * A, uv.y / 0.5), A, 0.9);
            let ed = barkEdge(cl, sx, 0.5);
            let gr = barkGroove(ed.e, 0.003);
            let fib = fnoiseD(vec2<f32>(uv.x * A * 4.0, uv.y / 0.15), A * 4.0);
            a = base * (0.75 + 0.3 * fib.x) * mix(0.35, 1.0, gr.x);
            slope = 0.005 * gr.y * ed.grad + 0.0015 * vec2<f32>(fib.y * A * 4.0 / C, fib.z / 0.15);
            cav = mix(0.4, 1.0, gr.x);
        }
        case 6u: {
            let d = barkPineUpper(uv, C, base, pix);
            a = d.a; cav = d.cav; slope = d.slope;
        }
        case 9u: {
            // Alder: smooth dark grey with pale, short horizontal lenticels; on an old trunk's foot shallow fissures
            // into small squarish plates; greenish algae on one side.
            let A = barkWrapCells(C, 0.05);
            let cl = barkCell(vec2<f32>(uv.x * A, uv.y / 0.03), A, 0.8);
            let gm = cl.g * vec2<f32>(C / A, 0.03);
            let len = (C / A) * (0.12 + 0.3 * cl.id);
            let lent = (1.0 - smoothstep(0.0012, 0.0026, abs(gm.y))) * (1.0 - smoothstep(len * 0.6, len, abs(gm.x))) * step(0.35, cl.id);
            let mott = fnoiseWrap(uv.x, uv.y / 0.25, max(3.0, round(A / 3.0)));
            a = base * (0.88 + 0.25 * mott);
            a = mix(a, vec3<f32>(0.2, 0.19, 0.17), lent * 0.7);
            a = mix(a, vec3<f32>(0.07, 0.085, 0.05), smoothstep(0.55, 0.8, fnoiseWrap(uv.x + 0.1, uv.y / 0.6, 3.0)) * 0.4);
            slope = vec2<f32>(0.0, 0.0012 * lent * sign(gm.y) / 0.0026);
            let old = 1.0 - smoothstep(0.6, 2.2, height + 0.6 * fnoiseWrap(uv.x, 0.2, 4.0));
            if (old > 0.0 && radius > 0.12) {
                let ce = barkCells(uv, C, 0.045, 0.07, 0.9, 0.8);
                let gr = barkGroove(ce.e, 0.004);
                a = mix(a, a * mix(0.35, 1.0, gr.x), old);
                slope += old * 0.004 * gr.y * ce.grad;
                cav = mix(1.0, mix(0.5, 1.0, gr.x), old);
            }
        }
        case 10u: {
            // Maple: grey, in shallow ridges along the trunk that part and join (a fine net of narrow cells), a little
            // browner in the furrows; smooth on young stems.
            let ce = barkCells(uv, C, 0.022, 0.09, 1.0, 1.1);
            let r = barkRise(ce.e, 0.0015, 0.006);
            let young = smoothstep(0.12, 0.05, radius);
            let fur = (1.0 - r.x) * (1.0 - young);
            let mott = fnoiseWrap(uv.x, uv.y / 0.3, max(3.0, round(C / 0.1)));
            a = base * (0.9 + 0.2 * mott) * (1.0 + 0.15 * (ce.id - 0.5));
            a = mix(a, base * vec3<f32>(0.55, 0.48, 0.42), fur * 0.8);
            slope = 0.01 * r.y * ce.grad * (1.0 - young);
            cav = mix(1.0, 0.55, fur);
        }
        case 7u: {
            // Tropical: smooth and pale with fine fibres along, lichen blotches, mossy near the ground.
            let A = barkWrapCells(C, 0.012);
            let fib = fnoiseD(vec2<f32>(uv.x * A, uv.y / 0.2), A);
            let l = fnoiseWrap(uv.x, uv.y * 1.2, 6.0);
            a = base * (0.85 + 0.25 * fnoiseWrap(uv.x, uv.y * 5.0, 11.0)) * (0.92 + 0.16 * fib.x);
            a = mix(a, vec3<f32>(0.16, 0.16, 0.13), smoothstep(0.62, 0.78, l) * 0.35);
            a = mix(a, vec3<f32>(0.18, 0.24, 0.12), smoothstep(0.8, 0.9, fnoiseWrap(uv.x + 0.5, uv.y * 0.8, 4.0)) * 0.5 * (1.0 - smoothstep(0.0, 6.0, height)));
            slope = 0.0012 * vec2<f32>(fib.y * A / C, fib.z / 0.2);
        }
        default: {}
    }
    // Slopes past 1.6 (furrow walls) are clipped: the normal stays on the visible side, and walls do not glint.
    let sl = length(slope);
    slope *= min(1.0, 1.6 / max(sl, 1e-6));
    o.albedo = mix(o.albedo, a, k);
    o.cavity = mix(meanC, cav, k);
    o.slope = slope * k;
    return o;
}
// The old entry point: albedo and cavity at a footprint (impostor bakes, far draws).
fn treeBark(style: f32, base: vec3<f32>, uv: vec2<f32>, height: f32) -> Bark {
    let s = treeBarkSurface(style, base, uv, height, 0.3, 1.0);
    return Bark(s.albedo, s.cavity);
}
// The bark's shading normal: the surface's slope along the branch's own frame, from the screen derivatives of the
// position and the bark's (around, along) coordinates (Schüler 2013, normal mapping without tangents). The around
// coordinate wraps at 1; its derivative is taken the short way round.
fn treeBarkNormal(n: vec3<f32>, dp1: vec3<f32>, dp2: vec3<f32>, duv1In: vec2<f32>, duv2In: vec2<f32>, slope: vec2<f32>) -> vec3<f32> {
    let duv1 = vec2<f32>(duv1In.x - round(duv1In.x), duv1In.y);
    let duv2 = vec2<f32>(duv2In.x - round(duv2In.x), duv2In.y);
    let p2 = cross(dp2, n); let p1 = cross(n, dp1);
    var T = p2 * duv1.x + p1 * duv2.x;
    var B = p2 * duv1.y + p1 * duv2.y;
    T = T - n * dot(n, T); B = B - n * dot(n, B);
    let lt = length(T); let lb = length(B);
    if (lt < 1e-9 || lb < 1e-9) { return n; }
    T /= lt; B /= lb;
    return normalize(n - T * slope.x - B * slope.y);
}
// A broad leaf's face (treeMesh.js leaf): its midrib and side veins paler, its margin darker, a little lighter toward
// the tip, and folded along the midrib (the slope tilts each half's normal). lu: across (-0.5..0.5 at the widest), lv:
// along (0 stalk, 1 tip); px: the leaf's length in pixels (detail fades out under ~12).
struct LeafFace { albedo: vec3<f32>, slope: vec2<f32> };
fn treeLeaf(albedo: vec3<f32>, lu: f32, lv: f32, px: f32) -> LeafFace {
    let k = saturate((px - 10.0) / 14.0);
    if (k <= 0.0) { return LeafFace(albedo, vec2<f32>(0.0)); }
    let w = abs(lu) * 2.0;
    // Its half-width along it: the rounded outline's (full from a quarter to 0.6 of its length; the kite of the farther
    // LODs is close enough).
    let edge = max(select(select(1.0, (1.0 - lv) / 0.4, lv > 0.6), 0.72 * lv / 0.25, lv < 0.25), 0.05);
    let across = saturate(w / edge);
    let midrib = 1.0 - smoothstep(0.025, 0.07, w);
    let vp = lv * 7.0 - w * 1.6;
    let vd = min(fract(vp), 1.0 - fract(vp));
    let vein = (1.0 - smoothstep(0.03, 0.08, vd)) * (1.0 - smoothstep(0.6, 0.9, across)) * (1.0 - midrib);
    var a = albedo * (0.9 + 0.16 * lv);
    a = a * mix(vec3<f32>(1.0), vec3<f32>(1.45, 1.35, 0.85), 0.7 * midrib + 0.3 * vein);
    a = a * mix(1.0, 0.75, smoothstep(0.65, 1.0, across));
    let slope = vec2<f32>(sign(lu) * 0.22 * (1.0 - 0.5 * across), -0.06);
    return LeafFace(mix(albedo, a, k), slope * k);
}
// Needle ribbons (treeMesh.js ribbon needleUV: uv = (0.5 + 0.5 x across / half-width, metres along)) are cut to their
// needles: a pine shoot's brush, needles leaving its axis forward on both sides; a spruce spray, side shoots leaving its
// axis like a feather's barbs, each with short needles of its own. Needles thinner than a pixel are kept about a pixel
// wide; as their spacing falls under two pixels or so the cut turns to the needles' outline (no shimmer), and the
// colour to its mean (the impostor bake takes that). The translucency (params.w) tells them apart: over 0.375 a brush.
struct NeedleFace { albedo: vec3<f32>, alpha: f32 };
// Needles along an axis: lines along - across * cotA = k * spacing (across >= 0, metres); each needle its own length
// (shares of reach) by its hash. Returns (coverage, the needle's hash, across over its length).
fn needleLines(along: f32, across: f32, spacing: f32, cotA: f32, width: f32, pix: f32, seed: f32, reach: f32) -> vec3<f32> {
    let q = (along - across * cotA) / spacing;
    let k = floor(q + 0.5);
    let h = fhash(vec2<f32>(k, seed));
    let len = reach * (0.68 + 0.32 * h);
    let perp = abs(q - k) * spacing / sqrt(1.0 + cotA * cotA);
    let w = max(width, pix * 0.8);
    let line = saturate((0.5 * w - perp) / max(pix, 1e-5) + 0.5);
    let inLen = saturate((len - across) / max(pix, 1e-5) + 0.5);
    return vec3<f32>(line * inLen, h, across / max(len, 1e-5));
}
fn treeNeedleFace(albedo: vec3<f32>, uv: vec2<f32>, pix: f32, brush: bool) -> NeedleFace {
    let a = abs(uv.x - 0.5) * 2.0;
    let side = select(0.0, 31.0, uv.x > 0.5);
    let mean = albedo * 0.84;
    if (brush) {
        let H = 0.075;
        let x = a * H;
        // The outline when needles are not resolved: each third needle's length, softly.
        let g = needleLines(uv.y, x, 0.042, 1.0, 0.042, pix, side + 7.0, H);
        let outline = saturate((H * (0.72 + 0.28 * g.y) - x) / max(pix, 1e-5) + 0.5);
        let rv = saturate((0.0099 / max(pix, 1e-5) - 0.9) / 0.8);
        // Each of a brush's three ribbons carries a third of its needles: about 1.4 cm apart along a side (only where
        // they are resolved).
        var n = vec3<f32>(0.0, 0.5, 0.5);
        if (rv > 0.0) { n = needleLines(uv.y, x, 0.014, 1.0, 0.0017, pix, side, H); }
        let core = 1.0 - smoothstep(0.08, 0.14, a);
        let cov = max(core, mix(outline, n.x, rv));
        // A needle lighter along its middle and toward its tip, each a little different; the axis darker.
        let shade = mix(0.8, 1.05, n.z) * mix(0.85, 1.12, n.y);
        let c = mix(mean, albedo * shade, rv * (1.0 - core));
        return NeedleFace(mix(c, albedo * 0.6, core * 0.5), cov);
    }
    let H = 0.1;
    let x = a * H;
    // Side shoots, about 3.5 cm apart, 55 degrees forward; along each, needles both sides, short.
    let rv1 = saturate((0.0028 / max(pix, 1e-5) - 0.9) / 0.8);
    let rv2 = saturate((0.02 / max(pix, 1e-5) - 0.9) / 0.8);
    let envelope = saturate((0.9 - a) * 8.0);
    let axis = 1.0 - smoothstep(0.02, 0.05, a);
    // Side shoots unresolved: the spray's outline, its mean colour.
    if (rv2 <= 0.0) { return NeedleFace(mix(mean, vec3<f32>(0.09, 0.055, 0.035), axis * 0.7), max(axis, envelope)); }
    let sq = (uv.y - x * 0.7) / 0.035;
    let sk = floor(sq + 0.5);
    let sh = fhash(vec2<f32>(sk, side + 3.0));
    let shootLen = 0.62 + 0.38 * sh;
    let ds = (sq - sk) * 0.035 * 0.819;                 // across the side shoot (m), signed
    let us = x / 0.819;                                 // along it (m)
    let taper = saturate(1.0 - a / shootLen);
    let rs = 0.012 * (0.45 + 0.55 * sqrt(taper));
    let nn = needleLines(us, abs(ds), 0.004, 0.9, 0.0011, pix, sk * 13.0 + side + select(0.0, 5.0, ds > 0.0), rs);
    let shootCore = saturate((0.0015 - abs(ds)) / max(pix, 1e-5) + 0.5) * step(a, shootLen);
    let needles = max(nn.x * step(a, shootLen + 0.05), shootCore);
    let shootSolid = saturate((rs * 0.85 - abs(ds)) / max(pix, 1e-5) + 0.5) * saturate((shootLen - a) * 20.0 + 0.5);
    let cov = max(axis, mix(envelope, mix(shootSolid, needles, rv1), rv2));
    let shade = mix(0.82, 1.08, nn.z) * mix(0.88, 1.1, sh);
    var c = mix(mean, albedo * shade, rv2);
    c = mix(c, vec3<f32>(0.09, 0.055, 0.035), axis * 0.7);
    return NeedleFace(c, cov);
}
// The mean colour of a needle ribbon (far draws without the cut).
fn treeNeedles(albedo: vec3<f32>, uv: vec2<f32>, pix: f32) -> vec3<f32> { return albedo * 0.84; }
// Metres a pixel spans, from the screen derivatives of the position.
fn treePixelSize(dp1: vec3<f32>, dp2: vec3<f32>) -> f32 { return max(length(dp1), length(dp2)); }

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
    // (Inner leaves, deep in the crown by its baked occlusion, see little of the sun.)
    var direct = select(max(ndl, 0.0), max((ndl + 0.45) / 1.45, 0.0) * mix(0.25, 1.0, ao * sqrt(ao)), foliage);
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
