// A small, deliberately independent representation experiment. Coordinates
// are metres in a local tangent plane; this is not the planet implementation.
export const shader = /* wgsl */`
struct Params { size: vec2f, coverage: f32, sunAngle: f32, view: f32, volume: f32 }
@group(0) @binding(0) var<uniform> u: Params;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(p[i], 0.0, 1.0);
}
fn hash(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }
fn noise(p: vec2f) -> f32 {
    let i = floor(p); let f = fract(p); let s = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2f(1, 0)), s.x), mix(hash(i + vec2f(0, 1)), hash(i + vec2f(1, 1)), s.x), s.y);
}
fn terrain(p: vec2f) -> f32 {
    return 20.0 * sin(p.x * 0.002) * cos(p.y * 0.0018) + 12.0 * noise(p * 0.004) + 2.0 * noise(p * 0.022);
}
// Region-scale cover controls the probability of individual stable crowns.
// This toy field intentionally exposes gaps and edges for evaluation.
fn cover(p: vec2f) -> f32 {
    if (u.coverage <= 0.0) { return 0.0; }
    let region = noise(p * 0.0017) * 0.7 + noise(p * 0.004) * 0.3;
    return smoothstep(0.3, 0.57, region + (u.coverage - 0.5) * 0.75);
}
// Distance is conservative only approximately; it is for a visual experiment.
// Material: 0 ground, 1 crown, 2 trunk.
fn scene(p: vec3f) -> vec3f {
    var out = vec3f((p.y - terrain(p.xz)) * 0.8, 0.0, 0.0);
    let cellSize = 13.0;
    let base = floor(p.xz / cellSize);
    for (var j = -1; j <= 1; j++) {
        for (var i = -1; i <= 1; i++) {
            let cell = base + vec2f(f32(i), f32(j));
            let h = hash(cell + 17.0); let z = hash(cell + 81.0);
            let pos = (cell + vec2f(0.18 + 0.64 * h, 0.18 + 0.64 * z)) * cellSize;
            if (hash(cell + 39.0) >= cover(pos)) { continue; }
            let ground = terrain(pos);
            let height = mix(15.0, 29.0, hash(cell + 51.0));
            let radius = mix(3.7, 6.3, h);
            let center = vec3f(pos.x, ground + height * 0.72, pos.y);
            let q = (p - center) / vec3f(radius, height * 0.36, radius);
            var crown = (length(q) - 1.0) * radius;
            // Most of this first biome is conifer. A tapered profile and
            // broken, irregular tiers make the crown read as branches, not a ball.
            if (z < 0.72) {
                let y = (p.y - ground) / height;
                let tier = 0.80 + 0.20 * sin(y * 48.0 + h * 5.0);
                let irregular = 0.83 + 0.28 * noise(p.xz * 0.19 + cell * 0.37);
                let width = radius * clamp((1.02 - y) * 1.55, 0.0, 1.0) * tier * irregular;
                crown = max(length(p.xz - pos) - width, max((0.19 - y) * height, (y - 1.0) * height));
            } else {
                crown += (noise(p.xz * 0.31 + p.y * 0.12) - 0.5) * 1.0;
            }
            if (crown < out.x) { out = vec3f(crown, 1.0, z); }
            let trunk = max(length(p.xz - pos) - 0.35, abs(p.y - ground - height * 0.38) - height * 0.38);
            if (trunk < out.x) { out = vec3f(trunk, 2.0, z); }
        }
    }
    return out;
}
fn normal(p: vec3f) -> vec3f {
    let e = 0.35;
    return normalize(vec3f(scene(p + vec3f(e, 0, 0)).x - scene(p - vec3f(e, 0, 0)).x,
        scene(p + vec3f(0, e, 0)).x - scene(p - vec3f(0, e, 0)).x,
        scene(p + vec3f(0, 0, e)).x - scene(p - vec3f(0, 0, e)).x));
}
@fragment fn fs(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
    let uv = (pixel.xy * 2.0 - u.size) / u.size.y;
    var ro = vec3f(0.0, 220.0, -250.0); var lookAt = vec3f(0.0, 15.0, 300.0);
    if (u.view > 0.5 && u.view < 1.5) { ro = vec3f(-300.0, 100.0, -380.0); lookAt = vec3f(0.0, 35.0, 300.0); }
    if (u.view > 1.5) { ro = vec3f(150.0, terrain(vec2f(150.0, 170.0)) + 2.0, 170.0); lookAt = ro + vec3f(0.05, 0.08, 1.0); }
    let forward = normalize(lookAt - ro); let right = normalize(cross(forward, vec3f(0, 1, 0)));
    let up = cross(right, forward);
    let rd = normalize(forward + right * uv.x * 0.72 - up * uv.y * 0.72);
    let sun = normalize(vec3f(-0.6 * cos(u.sunAngle), sin(u.sunAngle), 0.8 * cos(u.sunAngle)));
    let sky = mix(vec3f(0.72, 0.80, 0.82), vec3f(0.32, 0.55, 0.72), clamp(rd.y * 1.7 + 0.15, 0.0, 1.0));
    var t = 0.0; var hit = vec3f(1.0, 0.0, 0.0); var found = false;
    var transmittance = 1.0; var accumulated = vec3f(0.0);
    for (var i = 0; i < 360; i++) {
        let p = ro + rd * t;
        hit = scene(p);
        if (u.volume > 0.5 && hit.y > 0.5 && hit.y < 1.5 && hit.x < 0.6) {
            let step = 1.5;
            let clump = 0.55 + 0.9 * noise(p.xz * 0.42 + p.y * 0.25);
            let density = (1.0 - smoothstep(-0.9, 0.6, hit.x)) * clump;
            let alpha = 1.0 - exp(-density * step * 0.55);
            let heightLight = clamp((p.y - terrain(p.xz)) / 25.0, 0.0, 1.0);
            let leaf = mix(vec3f(0.055, 0.105, 0.032), vec3f(0.20, 0.28, 0.075), hit.z * 0.45 + heightLight * 0.45);
            let light = 0.55 + 0.45 * heightLight + 0.12 * max(dot(rd, sun), 0.0);
            accumulated += transmittance * alpha * leaf * light;
            transmittance *= 1.0 - alpha;
            if (transmittance < 0.01) { break; }
            t += step;
        } else {
            if (hit.x < 0.22) { found = true; break; }
            t += clamp(hit.x * 0.65, 0.25, 20.0);
        }
        if (t > 2500.0) { break; }
    }
    if (!found) { return vec4f(pow(accumulated + transmittance * sky, vec3f(0.85)), 1.0); }
    let p = ro + rd * t; let n = normal(p); let ndl = max(dot(n, sun), 0.0);
    var base = mix(vec3f(0.19, 0.23, 0.10), vec3f(0.32, 0.29, 0.17), noise(p.xz * 0.08));
    if (hit.y > 0.5 && hit.y < 1.5) {
        let detail = noise(p.xz * 0.8 + p.y * 0.25);
        base = mix(vec3f(0.065, 0.13, 0.043), vec3f(0.24, 0.32, 0.10), hit.z * 0.65 + detail * 0.35);
        base *= mix(0.72, 1.22, detail);
    }
    if (hit.y > 1.5) { base = vec3f(0.25, 0.20, 0.13); }
    // Coarse visibility test, deliberately expensive, to establish whether
    // canopy/ground light interaction helps the visual target before baking it.
    var visibility = 1.0;
    var st = 2.0;
    for (var i = 0; i < 14 && st < 75.0; i++) {
        let d = scene(p + sun * st).x;
        if (d < 0.15) { visibility = 0.15; break; }
        st += clamp(d * 0.8, 1.5, 9.0);
    }
    let lighting = 0.26 + 0.92 * ndl * visibility + 0.13 * max(n.y, 0.0);
    let color = base * lighting;
    let fog = 1.0 - exp(-t * 0.00075);
    return vec4f(pow(accumulated + transmittance * mix(color, sky, fog), vec3f(0.85)), 1.0);
}
`;
