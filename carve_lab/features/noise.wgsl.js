// WGSL helpers every feature generator can use: hashes, gradient noise,
// smooth minimum/maximum and the band limit for coarse meshes.

export const FEATURE_NOISE_WGSL = /* wgsl */`
fn hashU(v: vec3<i32>) -> u32 {
    var h = bitcast<u32>(v.x) * 0x8da6b343u;
    h ^= bitcast<u32>(v.y) * 0xd8163841u;
    h ^= bitcast<u32>(v.z) * 0xcb1ab31fu;
    h ^= h >> 15u; h *= 0x2c1b3c6du;
    h ^= h >> 12u; h *= 0x297a2d39u;
    h ^= h >> 15u;
    return h;
}
// 0..1
fn hash3(v: vec3<i32>) -> f32 { return f32(hashU(v) >> 8u) / 16777216.0; }

fn cornerGrad(i: vec3<i32>, f: vec3<f32>) -> f32 {
    let h = hashU(i);
    let g = vec3<f32>(f32(h & 1023u), f32((h >> 10u) & 1023u), f32((h >> 20u) & 1023u)) / 511.5 - 1.0;
    return dot(g, f);
}
// Gradient noise, roughly -1..1, one feature per unit.
fn noise3(p: vec3<f32>) -> f32 {
    let b = floor(p);
    let i = vec3<i32>(b);
    let f = p - b;
    let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    let x00 = mix(cornerGrad(i, f), cornerGrad(i + vec3<i32>(1, 0, 0), f - vec3<f32>(1.0, 0.0, 0.0)), u.x);
    let x10 = mix(cornerGrad(i + vec3<i32>(0, 1, 0), f - vec3<f32>(0.0, 1.0, 0.0)), cornerGrad(i + vec3<i32>(1, 1, 0), f - vec3<f32>(1.0, 1.0, 0.0)), u.x);
    let x01 = mix(cornerGrad(i + vec3<i32>(0, 0, 1), f - vec3<f32>(0.0, 0.0, 1.0)), cornerGrad(i + vec3<i32>(1, 0, 1), f - vec3<f32>(1.0, 0.0, 1.0)), u.x);
    let x11 = mix(cornerGrad(i + vec3<i32>(0, 1, 1), f - vec3<f32>(0.0, 1.0, 1.0)), cornerGrad(i + vec3<i32>(1, 1, 1), f - vec3<f32>(1.0, 1.0, 1.0)), u.x);
    return 1.4 * mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

// How much of a detail of this wavelength a mesh with this cell size can carry (1 all, 0 none).
fn bandLimit(wavelength: f32, cell: f32) -> f32 {
    return 1.0 - smoothstep(0.25, 0.55, cell / wavelength);
}

// Exact maximum/minimum when |a - b| >= k, rounded otherwise.
fn smax(a: f32, b: f32, k: f32) -> f32 {
    let h = max(k - abs(a - b), 0.0) / k;
    return max(a, b) + h * h * k * 0.25;
}
fn smin(a: f32, b: f32, k: f32) -> f32 { return -smax(-a, -b, k); }
`;
