// Meshes free-standing rocks on the GPU, one grid at a time: the pieces of the
// library are built once and then drawn many times.
//
// Surface Nets, but each vertex goes to where the surface's tangent planes
// around it meet, so that broken edges stay sharp instead of coming out as
// teeth. Occlusion is measured in the field and stored with the vertex. The
// mesh is open at the bottom of the grid, deep in the ground.

import { FEATURE_NOISE_WGSL } from '../../core/world/carve/features/noise.wgsl.js';
import { INSERT_VERTEX_WGSL, VERTEX_BYTES } from '../../core/world/carve/insert/insertMesh.wgsl.js';
import { packBlocks } from './rockShapes.js';
import { packRockBuild, ROCK_BUILD_BYTES, ROCK_BUILD_WGSL, ROCK_FIELD_WGSL } from './rockField.wgsl.js';

/** Cells along a rock's longest side, finest first. */
export const LODS = Object.freeze([120, 60, 30, 15]);
const STEPS = 65535;
const ENTRY_POINTS = ['sampleField', 'findCells', 'placeVertices', 'connect'];

export const ROCK_MESH_WGSL = /* wgsl */`
${ROCK_BUILD_WGSL}
struct Counters { vertices: atomic<u32>, indices: atomic<u32>, vertexCapacity: u32, indexCapacity: u32 }
@group(0) @binding(0) var<uniform> rock: RockBuild;
@group(0) @binding(1) var<storage, read> blocks: array<f32>;
@group(0) @binding(2) var<storage, read_write> field: array<f32>;
@group(0) @binding(3) var<storage, read_write> cells: array<u32>;       // vertex per cell, then the list of cells that have one
@group(0) @binding(4) var<storage, read_write> counters: Counters;
@group(0) @binding(5) var<storage, read_write> vertices: array<u32>;    // three words each
@group(0) @binding(6) var<storage, read_write> indices: array<u32>;
${FEATURE_NOISE_WGSL}
${INSERT_VERTEX_WGSL}
${ROCK_FIELD_WGSL}
const NONE: u32 = 0xffffffffu;

fn sampleIndex(c: vec3<i32>) -> i32 { let n = rock.cells + 1; return (c.z * n.y + c.y) * n.x + c.x; }
fn cellIndex(c: vec3<i32>) -> i32 { return (c.z * rock.cells.y + c.y) * rock.cells.x + c.x; }
fn pointOf(c: vec3<i32>) -> vec3<f32> { return rock.lo + vec3<f32>(c) * rock.cell; }
fn cellOf(i: i32) -> vec3<i32> { let n = rock.cells; return vec3<i32>(i % n.x, (i / n.x) % n.y, i / (n.x * n.y)); }

@compute @workgroup_size(4, 4, 4)
fn sampleField(@builtin(global_invocation_id) id: vec3<u32>) {
    let c = vec3<i32>(id);
    if (any(c > rock.cells)) { return; }
    var d = rockSolid(pointOf(c));
    // Closed at the sides and the top, whatever the box.
    if (any(c.xy == vec2<i32>(0)) || any(c == rock.cells)) { d = max(d, 0.5 * rock.cell); }
    field[sampleIndex(c)] = select(d, 1.0e-5, abs(d) < 1.0e-5);
}

fn corner(c: vec3<i32>, k: i32) -> f32 { return field[sampleIndex(c + vec3<i32>(k & 1, (k >> 1u) & 1, k >> 2u))]; }

@compute @workgroup_size(4, 4, 4)
fn findCells(@builtin(global_invocation_id) id: vec3<u32>) {
    let c = vec3<i32>(id);
    if (any(c >= rock.cells)) { return; }
    var solid = 0;
    for (var k = 0; k < 8; k++) { solid += i32(corner(c, k) < 0.0); }
    let at = cellIndex(c);
    cells[at] = NONE;
    if (solid == 0 || solid == 8) { return; }
    let v = atomicAdd(&counters.vertices, 1u);
    cells[at] = v;
    if (v < counters.vertexCapacity) { cells[rock.cells.x * rock.cells.y * rock.cells.z + i32(v)] = u32(at); }
}

fn gradient(p: vec3<f32>, h: f32) -> vec3<f32> {
    let a = rockSolid(p + vec3<f32>(h, -h, -h));
    let b = rockSolid(p + vec3<f32>(-h, -h, h));
    let c = rockSolid(p + vec3<f32>(-h, h, -h));
    let d = rockSolid(p + vec3<f32>(h, h, h));
    let g = vec3<f32>(a - b - c + d, -a - b + c + d, -a + b - c + d);
    return g / max(length(g), 1.0e-6);
}

const EDGES = array<vec2<i32>, 12>(
    vec2<i32>(0, 1), vec2<i32>(2, 3), vec2<i32>(4, 5), vec2<i32>(6, 7),
    vec2<i32>(0, 2), vec2<i32>(1, 3), vec2<i32>(4, 6), vec2<i32>(5, 7),
    vec2<i32>(0, 4), vec2<i32>(1, 5), vec2<i32>(2, 6), vec2<i32>(3, 7));

// Share of the sky that the rock and level ground around it leave open.
fn openness(p: vec3<f32>, n: vec3<f32>) -> f32 {
    let side = normalize(cross(n, select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.z) > 0.9)));
    let other = cross(n, side);
    var sum = 0.0;
    var weight = 0.0;
    for (var i = 0; i < 10; i++) {
        let z = 1.0 - (f32(i) + 0.5) / 10.0 * 0.95;
        let r = sqrt(1.0 - z * z);
        let turn = f32(i) * 2.39996;
        let dir = n * z + (side * cos(turn) + other * sin(turn)) * r;
        var open = 1.0;
        var t = max(0.22, 1.6 * rock.cell);
        for (var k = 0; k < 5; k++) {
            let q = p + dir * t;
            let d = min(rockOnlySmooth(q), q.z + 0.25);
            open = min(open, clamp(d / (0.3 * t), 0.0, 1.0));
            t *= 1.9;
        }
        sum += open * z;
        weight += z;
    }
    return sum / weight;
}
fn rockOnlySmooth(p: vec3<f32>) -> f32 {
    let d = blocksAt(vec3<f32>(p.xy, max(p.z, 0.3))).x;
    if (rock.hasSoil < 0.5 || p.z < 0.0) { return d; }
    return min(d, p.z - soilTop(p.xy));
}

@compute @workgroup_size(64)
fn placeVertices(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
    let v = id.y * groups.x * 64u + id.x;
    if (v >= min(atomicLoad(&counters.vertices), counters.vertexCapacity)) { return; }
    let c = cellOf(i32(cells[rock.cells.x * rock.cells.y * rock.cells.z + i32(v)]));
    let base = pointOf(c);
    var at: array<vec3<f32>, 12>;
    var normal: array<vec3<f32>, 12>;
    var count = 0;
    var mean = vec3<f32>(0.0);
    for (var e = 0; e < 12; e++) {
        let pair = EDGES[e];
        var da = corner(c, pair.x);
        var db = corner(c, pair.y);
        if ((da < 0.0) == (db < 0.0)) { continue; }
        var a = base + vec3<f32>(vec3<i32>(pair.x & 1, (pair.x >> 1u) & 1, pair.x >> 2u)) * rock.cell;
        var b = base + vec3<f32>(vec3<i32>(pair.y & 1, (pair.y >> 1u) & 1, pair.y >> 2u)) * rock.cell;
        // The field is not linear between samples: narrow the crossing down.
        for (var k = 0; k < 2; k++) {
            let m = mix(a, b, clamp(da / (da - db), 0.1, 0.9));
            let d = rockSolid(m);
            if ((d < 0.0) == (da < 0.0)) { a = m; da = d; } else { b = m; db = d; }
        }
        let p = mix(a, b, clamp(da / (da - db), 0.0, 1.0));
        at[count] = p;
        normal[count] = gradient(p, 0.22 * rock.cell);
        mean += p;
        count++;
    }
    mean /= f32(max(count, 1));
    // Towards where all the tangent planes meet, starting from the middle.
    var p = mean;
    for (var k = 0; k < 10; k++) {
        var push = vec3<f32>(0.0);
        for (var i = 0; i < count; i++) { push += normal[i] * dot(normal[i], at[i] - p); }
        p += 0.9 * push / f32(max(count, 1));
    }
    p = clamp(p, base + 0.02 * rock.cell, base + 0.98 * rock.cell);
    let n = gradient(p, 0.5 * rock.cell);
    let parts = rockParts(p);
    let soil = clamp(0.5 + parts.z / max(0.5, 2.0 * rock.cell), 0.0, 1.0);
    let steps = vec3<u32>(clamp((p - rock.lo) / rock.unit, vec3<f32>(0.0), vec3<f32>(${STEPS - 1}.0)) + 0.5);
    let words = packVertex(steps, n, vec3<f32>(openness(p + 0.1 * n, n), soil, parts.y));
    vertices[v * 3u] = words.x;
    vertices[v * 3u + 1u] = words.y;
    vertices[v * 3u + 2u] = words.z;
}

@compute @workgroup_size(4, 4, 4)
fn connect(@builtin(global_invocation_id) id: vec3<u32>) {
    let c = vec3<i32>(id);
    if (any(c >= rock.cells)) { return; }
    let here = field[sampleIndex(c)] < 0.0;
    for (var axis = 0; axis < 3; axis++) {
        let u = (axis + 1) % 3;
        let v = (axis + 2) % 3;
        // At the bottom there are no cells on the other side: the mesh ends.
        if (c[u] == 0 || c[v] == 0) { continue; }
        var next = c;
        next[axis] += 1;
        if (here == (field[sampleIndex(next)] < 0.0)) { continue; }
        var du = vec3<i32>(0);
        du[u] = 1;
        var dv = vec3<i32>(0);
        dv[v] = 1;
        let q = array<u32, 4>(cells[cellIndex(c - du - dv)], cells[cellIndex(c - dv)], cells[cellIndex(c)], cells[cellIndex(c - du)]);
        if (max(max(q[0], q[1]), max(q[2], q[3])) >= counters.vertexCapacity) { continue; }
        let at = atomicAdd(&counters.indices, 6u);
        if (at + 6u > counters.indexCapacity) { continue; }
        // Split along the shorter diagonal. Counter-clockwise seen from outside.
        let short02 = span(q[0], q[2]) <= span(q[1], q[3]);
        var t = array<u32, 6>(q[0], q[1], q[2], q[0], q[2], q[3]);
        if (!short02) { t = array<u32, 6>(q[1], q[2], q[3], q[1], q[3], q[0]); }
        for (var k = 0u; k < 6u; k++) {
            let turned = k / 3u * 3u + (3u - k % 3u) % 3u;
            indices[at + k] = t[select(turned, k, here)];
        }
    }
}
fn span(a: u32, b: u32) -> f32 {
    let d = stepsOf(a) - stepsOf(b);
    return dot(d, d);
}
fn stepsOf(v: u32) -> vec3<f32> {
    return vec3<f32>(f32(vertices[v * 3u] & 0xffffu), f32(vertices[v * 3u] >> 16u), f32(vertices[v * 3u + 1u] & 0xffffu));
}
`;

/** The grid a rock is meshed on at a level of detail. */
export function rockGrid(shape, lod) {
    const size = shape.hi.map((h, i) => h - shape.lo[i]), cell = Math.max(...size) / LODS[lod];
    return { lo: shape.lo, cell, cells: size.map(s => Math.ceil(s / cell) + 1) };
}

export class RockMesher {
    constructor(device) {
        this.device = device;
        const C = GPUShaderStage.COMPUTE, module = device.createShaderModule({ label: 'lab rock mesh', code: ROCK_MESH_WGSL });
        this.layout = device.createBindGroupLayout({ label: 'lab rock mesh', entries: [
            { binding: 0, visibility: C, buffer: { type: 'uniform' } }, { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
            ...[2, 3, 4, 5, 6].map(binding => ({ binding, visibility: C, buffer: { type: 'storage' } }))] });
        const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
        this.ready = Promise.all(ENTRY_POINTS.map(entryPoint => device.createComputePipelineAsync({ label: `lab rock ${entryPoint}`, layout, compute: { module, entryPoint } })))
            .then((p) => { this.pipelines = p; });
    }

    /**
     * Mesh one rock at one level of detail.
     * @returns {Promise<{ vertices: GPUBuffer, indices: GPUBuffer, vertexCount: number, indexCount: number, lo: number[], unit: number, cell: number }>}
     *   buffers with room to spare, for the caller to copy from and destroy
     */
    async build(shape, lod) {
        await this.ready;
        const { device } = this, U = GPUBufferUsage, grid = rockGrid(shape, lod), [x, y, z] = grid.cells, unit = Math.max(...grid.cells) * grid.cell / STEPS;
        const total = x * y * z, vertexCapacity = Math.min(total, 7 * (x * y + y * z + z * x)), indexCapacity = vertexCapacity * 7;
        const buffer = (label, size, usage, data = null) => {
            const b = device.createBuffer({ label: `lab rock ${label}`, size, usage });
            if (data) device.queue.writeBuffer(b, 0, data);
            return b;
        };
        const blocks = packBlocks(shape);
        const scratch = [
            buffer('build', ROCK_BUILD_BYTES, U.UNIFORM | U.COPY_DST, packRockBuild(shape, grid, unit)),
            buffer('blocks', blocks.byteLength, U.STORAGE | U.COPY_DST, blocks),
            buffer('field', (x + 1) * (y + 1) * (z + 1) * 4, U.STORAGE),
            buffer('cells', (total + vertexCapacity) * 4, U.STORAGE),
            buffer('counters', 16, U.STORAGE | U.COPY_DST | U.COPY_SRC, new Uint32Array([0, 0, vertexCapacity, indexCapacity])),
        ];
        const vertices = buffer('vertices', vertexCapacity * VERTEX_BYTES, U.STORAGE | U.COPY_SRC), indices = buffer('indices', indexCapacity * 4, U.STORAGE | U.COPY_SRC), read = buffer('counters (read)', 16, U.MAP_READ | U.COPY_DST);
        const group = device.createBindGroup({ layout: this.layout, entries: [...scratch, vertices, indices].map((b, binding) => ({ binding, resource: { buffer: b } })) });
        const encoder = device.createCommandEncoder({ label: 'lab rock mesh' }), pass = encoder.beginComputePass({ label: 'lab rock mesh' });
        const by4 = (n) => Math.ceil(n / 4), sizes = [[by4(x + 1), by4(y + 1), by4(z + 1)], [by4(x), by4(y), by4(z)], [64, Math.ceil(vertexCapacity / 4096)], [by4(x), by4(y), by4(z)]];
        pass.setBindGroup(0, group);
        this.pipelines.forEach((p, i) => { pass.setPipeline(p); pass.dispatchWorkgroups(...sizes[i]); });
        pass.end();
        encoder.copyBufferToBuffer(scratch[4], 0, read, 0, 16);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const [vertexCount, indexCount] = new Uint32Array(read.getMappedRange());
        for (const b of [...scratch, read]) b.destroy();
        if (vertexCount > vertexCapacity || indexCount > indexCapacity) {
            vertices.destroy(); indices.destroy();
            throw new Error(`rock ${shape.kind} ${shape.seed}: ${vertexCount} vertices, ${indexCount} indices overflow`);
        }
        return { vertices, indices, vertexCount, indexCount, lo: grid.lo, unit, cell: grid.cell };
    }
}

