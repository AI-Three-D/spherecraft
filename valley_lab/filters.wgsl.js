export const valleyFiltersWGSL = /* wgsl */ `
struct Params {
    grid: vec4u, // side, flow mode, stage, droplet walk length
    world: vec4i, // world sample origin inside this regional frame
    units: vec4f, // metres per cell, years, sea level, phase strength
    geology: vec4f, // incision, creep, walls, sediment
    shapes: vec4f, // floodplain, terraces, uplift, fine residual
};
struct Sample {
    surface: vec4f, // unfiltered, RuneVision, water level, edit weight
    geology: vec4f, // rainfall, rock strength, province, convergence
    reach: vec4f, // coarse area, distance, bed, grade
    climate: vec4f, // reach area, humidity, temperature, fan likelihood
};
struct Flow { a: vec4f, b: vec4f, grade: f32 };
@group(0) @binding(0) var<uniform> u: Params;
@group(0) @binding(1) var<storage, read> inputs: array<Sample>;
@group(0) @binding(2) var<storage, read> h: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> out: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> flows: array<Flow>;
@group(0) @binding(5) var<storage, read_write> sediment: array<atomic<i32>>;

const dirs = array<vec2i, 8>(vec2i(1,0), vec2i(0,1), vec2i(-1,0), vec2i(0,-1),
    vec2i(1,1), vec2i(-1,1), vec2i(-1,-1), vec2i(1,-1));
const opposite = array<u32, 8>(2u, 3u, 0u, 1u, 6u, 7u, 4u, 5u);
const coarseRain = 1e-6;
fn valid(id: vec3u) -> bool { return all(id.xy < vec2u(u.grid.x)); }
fn index(p: vec2i) -> u32 { return u32(p.y) * u.grid.x + u32(p.x); }
fn outside(p: vec2i, m: i32) -> bool {
    return any(p < vec2i(m)) || any(p >= vec2i(i32(u.grid.x) - m));
}
fn at(p: vec2i) -> u32 { return index(clamp(p, vec2i(0), vec2i(i32(u.grid.x) - 1))); }
fn lengthStep(d: u32) -> f32 { return select(1.41421356, 1.0, d < 4u); }
fn inputProtected(a: Sample) -> bool { return a.surface.w <= 0.0; }

fn protectCoast(a: Sample, proposal: f32) -> f32 {
    let height = a.surface.x;
    let above = height - u.units.z;
    if (above <= 0.0 || proposal >= height) { return proposal; }
    // Bend a cut into its existing coastal base level with a C1 saturation.
    // Start tapering only when the proposed cut would exhaust the clearance.
    let available = above * 0.97;
    let cut = height - proposal;
    let bend = 0.66 * available;
    if (cut <= bend) { return proposal; }
    let room = available - bend;
    return height - available + room / (1.0 + (cut - bend) / max(room, 0.0001));
}

fn terraceHeight(z: f32, step: f32) -> f32 {
    let v = z / step;
    return step * (floor(v) + smoothstep(0.19, 0.81, fract(v)));
}

fn bell(distance: f32, scale: f32) -> f32 {
    let d = distance / max(scale, 1.0);
    return exp(-d * d) * (1.0 - smoothstep(1.55, 2.6, d));
}

@compute @workgroup_size(8, 8)
fn initialise(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let i = index(vec2i(id.xy));
    let a = inputs[i];
    out[i] = vec4f(a.surface.x, a.reach.x * 0.08, 0.0, 0.0);
}

// Coarse channel position, area and slope supply the nonlocal information.
// The modes use only per-reach envelopes and never assign a new watershed.
@compute @workgroup_size(8, 8)
fn profile(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let i = index(vec2i(id.xy));
    let a = inputs[i];
    let z = h[i].x;
    let d = a.reach.y;
    let q = a.climate.x;
    let g = a.reach.w;
    let rock = smoothstep(0.42, 0.78, a.geology.y);
    let rainfall = mix(0.72, 1.15, smoothstep(0.28, 1.3, a.geology.x));
    let alluvial = 1.0 - smoothstep(0.018, 0.095, g);
    let power = smoothstep(0.18, 0.9, q);
    let youngRock = rock * smoothstep(0.03, 0.20, g) * smoothstep(0.32, 1.45, u.geology.z);
    let depth = (28.0 + 20.0 * log(1.0 + q)) * rainfall * u.geology.x * power;
    let width = (144.0 + 112.0 * log(1.0 + q)) * mix(0.9, 1.24, u.geology.y * 0.5);
    let apron = (42.0 + 26.0 * sqrt(q)) * alluvial * u.shapes.x;
    let usableD = max(0.0, d - apron);
    let x = usableD / width;
    let influence = (1.0 - smoothstep(0.18, 1.36, d / (width + apron))) * power;
    let elevation = max(0.0, a.surface.x - u.units.z);
    let uplift = u.shapes.z * a.geology.w * smoothstep(350.0, 1500.0, elevation);
    var result = z;
    if (u.grid.y == 2u && u.grid.z < 2u) {
        // A compact, continuously fading cut. The coarse bed may sit far
        // below the unfiltered sample beside a spur. Give the reach a
        // bounded cut budget, and spend its narrow component near the bed.
        let available = max(0.0, z - a.reach.z + depth * 0.56);
        let reachDepth = depth * (0.78 + g * 0.23) + power * 16.0 * youngRock;
        let limited = reachDepth * (1.0 - exp(-available / max(reachDepth, 0.25)));
        let floorWidth = mix(33.0, 25.0, youngRock) + apron * 0.82;
        let hillslopeWidth = (48.0 + 46.0 * log(1.0 + q)) * (1.0 + 0.36 * u.geology.y);
        if (u.grid.z == 0u) {
            result = z - bell(d, hillslopeWidth + apron * 0.55) * limited * 0.79
                + uplift * (14.0 + 0.044 * elevation) * (1.0 - 0.62 * influence);
        } else {
            let cut = bell(d, floorWidth) * limited * (0.49 + 0.41 * youngRock);
            result = z - cut + bell(abs(d - apron), max(15.0, apron)) * a.climate.w
                * min(6.0, depth * 0.06 * u.geology.w) * smoothstep(20.0, 52.0, d) * alluvial;
        }
    } else if (u.grid.z == 0u) {
        let broad = depth * pow(max(0.0, 1.0 - smoothstep(0.0, 1.1, d / (width * 1.3))), 1.25);
        let confined = clamp((a.surface.x - a.reach.z + 2.0) / 38.0, 0.0, 1.0);
        let toe = mix(0.45, 1.0, confined);
        result = z - broad * toe + uplift * (18.0 + 0.055 * elevation) * (1.0 - 0.72 * influence);
    } else if (u.grid.z == 1u) {
        let valleyGrade = mix(0.23, 0.57, rock) * mix(0.85, 1.25, 1.0 - alluvial);
        let bank = valleyGrade * usableD * smoothstep(0.0, mix(128.0, 36.0, youngRock), usableD + 12.0);
        // Both rounded and gorge profiles begin at the same downstream bed.
        // The steep component is restricted to steep, competent reaches.
        let gorge = youngRock * depth * (1.0 - smoothstep(14.0, 126.0, d));
        let envelope = a.reach.z - depth * 0.90 - gorge + bank;
        let gradeWeight = mix(0.86, 0.99, alluvial);
        let channel = influence * gradeWeight;
        let lateral = min(0.0, envelope - z) * channel;
        let localFloor = 0.22 * depth * (1.0 - smoothstep(0.0, max(18.0, apron), d));
        result = z + lateral - localFloor * alluvial;
    } else {
        let valleyDepth = max(0.0, a.reach.z - z + depth);
        let lowBank = 1.0 - smoothstep(32.0, 105.0 + apron * 0.8, d);
        let fan = 5.0 + 4.0 * log(1.0 + q);
        let retention = saturate(a.climate.w * 0.85 + alluvial * 0.34);
        let fanFoot = smoothstep(10.0, 44.0, d) * lowBank;
        let deposit = min(fan * u.geology.w * retention * fanFoot * power, valleyDepth * 0.38);
        let relative = max(0.0, z - (a.reach.z - depth));
        let pulse = terraceHeight(relative, mix(11.0, 25.0, rock)) - relative;
        let bench = smoothstep(28.0 + apron * 0.25, 85.0 + apron * 0.35, d)
            * (1.0 - smoothstep(118.0, 320.0, d)) * smoothstep(5.0, 28.0, relative);
        result = z + min(0.0, pulse) * min(u.shapes.y * 0.55, 1.0) * bench * influence + deposit;
    }
    out[i] = vec4f(mix(z, result, a.surface.w), h[i].yzw);
}

@compute @workgroup_size(8, 8)
fn route(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let p = vec2i(id.xy);
    let i = index(p);
    var w: array<f32, 8>;
    var sum = 0.0;
    var slope = 0.0;
    var largest = 0u;
    if (!outside(p, 1) && !inputProtected(inputs[i])) {
        for (var d = 0u; d < 8u; d++) {
            let s = max(0.0, (h[i].x - h[index(p + dirs[d])].x) / (lengthStep(d) * u.units.x));
            if (s > slope) { slope = s; largest = d; }
            let a = s * s;
            w[d] = a * s / lengthStep(d);
            sum += w[d];
        }
    }
    if (sum > 0.0) {
        for (var d = 0u; d < 8u; d++) {
            if (u.grid.y == 0u) { w[d] = select(0.0, 1.0, d == largest); }
            else { w[d] /= sum; }
        }
    }
    flows[i] = Flow(vec4f(w[0], w[1], w[2], w[3]), vec4f(w[4], w[5], w[6], w[7]), slope);
}

fn edgeWeight(f: Flow, d: u32) -> f32 {
    if (d < 4u) { return f.a[d]; }
    return f.b[d - 4u];
}

@compute @workgroup_size(8, 8)
fn erode(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let p = vec2i(id.xy);
    let i = index(p);
    let a = inputs[i];
    let src = h[i];
    if (outside(p, 1) || inputProtected(a)) { out[i] = src; return; }
    var discharge = a.geology.x * u.units.x * u.units.x * coarseRain;
    var upstream = 0.0;
    var laplacian = 0.0;
    for (var d = 0u; d < 8u; d++) {
        let j = index(p + dirs[d]);
        let strength = edgeWeight(flows[j], opposite[d]);
        discharge += strength * h[j].y * 0.85;
        upstream += strength * h[j].z;
        // Isotropic nine-point Laplacian. The configured step is split on the
        // host so the explicit positive weights always sum to at most one.
        let k = select(1.0 / 6.0, 2.0 / 3.0, d < 4u);
        laplacian += (h[j].x - src.x) * k;
    }
    let channel = a.climate.x * (1.0 - smoothstep(12.0, 130.0, a.reach.y));
    let background = max(a.reach.x * 0.025, channel * 0.44);
    discharge = max(discharge, background);
    let grade = flows[i].grade;
    let softRock = mix(1.20, 0.56, a.geology.y);
    let power = 0.00000115 * u.geology.x * sqrt(discharge * 1e6) * softRock * u.units.y / u.units.x;
    let cut = grade * u.units.x * power / (1.0 + power);
    let creep = 0.0012 * u.geology.y * u.units.y / (u.units.x * u.units.x);
    let uphill = max(0.0, a.surface.x - u.units.z);
    let lift = u.shapes.z * a.geology.w * smoothstep(300.0, 1600.0, uphill) * u.units.y * 0.000075;
    let pace = min(u.units.y / 6000.0, 1.0);
    let capacity = (0.20 + grade * 24.0) * sqrt(discharge) * pace;
    let deposit = max(0.0, upstream - capacity) * min(0.28 * u.geology.w * pace, 1.0);
    let nearBank = 1.0 - smoothstep(28.0, 115.0 + 25.0 * u.shapes.x, a.reach.y);
    let amount = (creep * laplacian + lift - cut + deposit * nearBank) * a.surface.w * u.units.w;
    out[i] = vec4f(src.x + amount, discharge, max(0.0, (upstream + cut - deposit * nearBank) * 0.93), src.w);
}

fn hash(value: u32) -> u32 {
    var x = value ^ (value >> 16u);
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    return x ^ (x >> 16u);
}

fn random(value: u32) -> f32 { return f32(hash(value) & 65535u) / 65536.0; }

fn level(origin: vec2i, p: vec2f) -> vec3f {
    let c = origin + vec2i(floor(p));
    let t = fract(p);
    let a = h[at(c)].x;
    let b = h[at(c + vec2i(1,0))].x;
    let d = h[at(c + vec2i(0,1))].x;
    let e = h[at(c + vec2i(1,1))].x;
    let value = mix(mix(a, b, t.x), mix(d, e, t.x), t.y);
    return vec3f(value, mix(b - a, e - d, t.y), mix(d - a, e - b, t.x));
}

fn spread(origin: vec2i, p: vec2f, amount: f32) {
    let c = origin + vec2i(floor(p));
    let t = fract(p);
    // Signed fixed point makes scatter addition independent of dispatch order.
    for (var y = 0i; y < 2i; y++) {
        for (var x = 0i; x < 2i; x++) {
            let k = c + vec2i(x, y);
            if (outside(k, 1)) { continue; }
            let i = index(k);
            let weight = select(1.0 - t.x, t.x, x == 1i) * select(1.0 - t.y, t.y, y == 1i);
            atomicAdd(&sediment[i], i32(round(amount * weight * inputs[i].surface.w * 4096.0)));
        }
    }
}

@compute @workgroup_size(8, 8)
fn droplets(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let p = vec2i(id.xy);
    if (outside(p, 2)) { return; }
    let i = index(p);
    let a = inputs[i];
    if (inputProtected(a)) { return; }
    let world = bitcast<vec2u>(p + u.world.xy);
    let k = (world.x * 1597334677u) ^ (world.y * 3812015801u) ^ (u32(u.world.z) * 2350498353u);
    var pos = 0.8 * vec2f(random(k), random(k + 81u)) + 0.1;
    var v = vec2f(0.0);
    var load = 0.0;
    var water = a.geology.x * u.units.y / 12000.0;
    for (var step = 0u; step < u.grid.w; step++) {
        let z = level(p, pos);
        let slope = length(z.yz);
        if (slope < 0.025 || water < 0.02) { break; }
        v = mix(-z.yz / slope, v, 0.21);
        let next = pos + normalize(v) * 0.78;
        let cell = p + vec2i(floor(next));
        if (outside(cell, 2) || inputProtected(inputs[index(cell)])) { break; }
        let drop = z.x - level(p, next).x;
        let coarse = inputs[index(cell)];
        let flux = 1.0 + 0.42 * log(1.0 + coarse.reach.x);
        let capacity = max(0.0, drop) * water * flux * 0.105;
        let deposit = min(load, max(0.0, load - capacity) * (0.2 + 0.17 * u.geology.w));
        let cut = min(max(0.0, drop) * 0.28,
            max(0.0, capacity - load) * 0.62 * u.geology.x * mix(1.20, 0.52, coarse.geology.y));
        spread(p, pos, deposit - cut);
        load += cut - deposit;
        water *= 0.91;
        if (drop < -0.15) { break; }
        pos = next;
    }
    // Remaining load leaves the bounded walk. It is not dumped in one cell
    // when the numerical reach is exhausted.
}

@compute @workgroup_size(8, 8)
fn applyDroplets(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let p = vec2i(id.xy);
    let i = index(p);
    let change = f32(atomicExchange(&sediment[i], 0)) / 4096.0;
    var lap = 0.0;
    for (var d = 0u; d < 4u; d++) { lap += h[at(p + dirs[d])].x - h[i].x; }
    let creep = 0.00065 * u.units.y * u.geology.y / (u.units.x * u.units.x);
    out[i] = vec4f(h[i].x + (change + lap * creep) * inputs[i].surface.w, h[i].yzw);
}

fn runevDelta(p: vec2i) -> f32 {
    let a = inputs[at(p)].surface;
    return a.y - a.x;
}

@compute @workgroup_size(8, 8)
fn finest(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let p = vec2i(id.xy);
    let i = index(p);
    let a = inputs[i];
    let delta = runevDelta(p);
    var broad = delta * 0.25;
    let scale = max(i32(round(49.0 / u.units.x)), 1i);
    // A symmetric, finite cut of the analytical RuneVision residual.
    for (var d = 0u; d < 8u; d++) { broad += runevDelta(p + dirs[d] * scale) * 0.09375; }
    let bank = smoothstep(13.0, 62.0, a.reach.y);
    let change = (delta - broad) * a.surface.w * bank * u.shapes.w;
    out[i] = vec4f(h[i].x + change, h[i].yzw);
}

@compute @workgroup_size(8, 8)
fn softenResidual(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let p = vec2i(id.xy);
    let i = index(p);
    let a = inputs[i];
    let original = h[i];
    if (inputProtected(a) || outside(p, 1)) { out[i] = original; return; }
    let residual = original.x - a.surface.x;
    var laplacian = 0.0;
    for (var d = 0u; d < 8u; d++) {
        let j = index(p + dirs[d]);
        let neighbour = inputs[j];
        let delta = h[j].x - neighbour.surface.x;
        let weight = select(0.45, 1.0, d < 4u);
        let unbroken = smoothstep(0.01, 0.6, neighbour.surface.w);
        laplacian += (delta - residual) * weight * unbroken;
    }
    // Regularize the modification, with the unfiltered land as a residual
    // reference. This avoids filling in the original terrain's small relief.
    let mixWeight = 0.128 * mix(0.46, 1.0, smoothstep(0.0, 34.0, a.reach.y));
    out[i] = vec4f(original.x + a.surface.w * mixWeight * laplacian, original.yzw);
}

@compute @workgroup_size(8, 8)
fn finishValley(@builtin(global_invocation_id) id: vec3u) {
    if (!valid(id)) { return; }
    let i = index(vec2i(id.xy));
    let a = inputs[i];
    let z = protectCoast(a, h[i].x);
    out[i] = vec4f(select(z, a.surface.x, inputProtected(a)), h[i].yzw);
}
`;
