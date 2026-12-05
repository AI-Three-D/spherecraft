import { createGroundMaterials } from '../core/renderer/terrain/materials/groundMaterials.js';
import { buildGroundSurfaceWGSL } from '../core/renderer/terrain/shaders/webgpu/groundSurface.wgsl.js';
import { upload } from '../neural_terrain_lab/gpu.js';
import { INPUT_FLOATS, NO_WATER } from './guide.js';

export const STYLE_COLORS = [
    [0.29, 0.33, 0.28], [0.39, 0.65, 0.45], [0.70, 0.36, 0.23], [0.81, 0.68, 0.32],
    [0.74, 0.51, 0.68], [0.24, 0.47, 0.57], [0.8, 0.55, 0.36],
];
export const STYLE_LABELS = ['Upland', 'Round valley', 'Rock reach', 'Alluvial floor', 'Fan or inlet', 'Authored water', 'Dry wash'];

const cameraCode = /* wgsl */ `
struct Camera { eye: vec4f, right: vec4f, up: vec4f, forward: vec4f, view: vec4f, light: vec4f }
@group(0) @binding(0) var<uniform> u: Camera;
fn project(world: vec3f) -> vec4f {
    let d = world - u.eye.xyz;
    let z = dot(d, u.forward.xyz);
    if (u.view.z > 0.5) {
        return vec4f(dot(d,u.right.xyz) * u.view.x, dot(d,u.up.xyz) * u.view.y,
            clamp(z / 20000.0, 0.0, 0.999), 1.0);
    }
    return vec4f(dot(d,u.right.xyz) * u.view.x, dot(d,u.up.xyz) * u.view.y, z - 5.0, z);
}
`;

const renderCode = /* wgsl */ `
@group(0) @binding(1) var groundAlbedo: texture_2d_array<f32>;
@group(0) @binding(2) var groundSurface: texture_2d_array<f32>;
@group(0) @binding(3) var groundSampler: sampler;
@group(0) @binding(4) var groundWideSampler: sampler;
struct V {
    @builtin(position) clip: vec4f,
    @location(0) world: vec3f,
    @location(1) normal: vec3f,
    @location(2) climate: vec3f,
    @location(3) style: vec3f,
    @location(4) water: f32,
};
@vertex fn terrainVertex(
    @location(0) pos: vec4f, @location(1) n: vec3f, @location(2) climate: vec3f, @location(3) style: vec3f
) -> V {
    return V(project(pos.xyz), pos.xyz, n, climate, style, pos.w);
}
fn displayColor(c: vec3f) -> vec3f {
    return pow(max(vec3f(0.0), c), vec3f(1.0 / 2.2));
}
@fragment fn terrainFragment(v: V) -> @location(0) vec4f {
    let up = vec3f(0.0, 1.0, 0.0);
    let N = normalize(v.normal);
    let direct = max(dot(N, u.light.xyz), 0.0);
    let d = distance(v.world, u.eye.xyz);
    var c = vec3f(0.15 + 0.55 * direct + 0.07 * N.y);
    if (u.view.w > 1.5) {
        c = v.style * (0.55 + 0.45 * direct);
    } else if (u.view.w > 0.5) {
        let local = vec3f(v.world.xz, v.world.y);
        let frame = GroundFrame(local, local, dpdx(local), dpdy(local), vec3f(1,0,0), vec3f(0,0,1), up);
        let eye = normalize(u.eye.xyz - v.world);
        let wet = smoothstep(0.0, 6.0, v.water);
        let far = smoothstep(820.0, 3100.0, d);
        let surface = shadeGround(frame, vec4f(1,0,0,0), wet, vec3f(0.15,0.19,0.11), far, N, eye, d,
            vec4f(v.climate.xy, 1, v.climate.z), v.world.y);
        let n = normalize(N - surface.gradient);
        let sun = max(dot(n, u.light.xyz), 0.0);
        let lighting = vec3f(0.33,0.41,0.52) * (0.44 + surface.open * 0.56)
            + vec3f(1.9,1.71,1.43) * sun;
        c = surface.albedo * lighting;
        let haze = smoothstep(1800.0, 6600.0, d) * (1.0 - u.view.z) * 0.44;
        c = mix(c, vec3f(0.34,0.42,0.47), haze);
    }
    return vec4f(displayColor(c), 1.0);
}
struct WaterVertex {
    @builtin(position) clip: vec4f,
    @location(0) world: vec3f,
    @location(1) depth: f32,
};
@vertex fn waterVertex(@location(0) p: vec4f) -> WaterVertex {
    return WaterVertex(project(p.xyz + vec3f(0,0.025,0)), p.xyz, p.w);
}
@fragment fn waterFragment(v: WaterVertex) -> @location(0) vec4f {
    let view = normalize(u.eye.xyz - v.world);
    let up = vec3f(0.0, 1.0, 0.0);
    let angle = max(dot(up, view), 0.0);
    let fresnel = 0.023 + 0.977 * pow(1.0 - angle, 5.0);
    let shallow = vec3f(0.15,0.23,0.12);
    let deep = vec3f(0.023,0.095,0.082);
    let body = mix(shallow, deep, 1.0 - exp(-max(v.depth, 0.0) * 0.48));
    let specular = pow(max(dot(up, normalize(view + u.light.xyz)), 0.0), 116.0);
    let reflected = vec3f(0.32,0.45,0.55);
    let c = mix(body, reflected, fresnel) + specular * vec3f(0.90,0.77,0.54);
    return vec4f(displayColor(c), 1.0);
}
@vertex fn pathVertex(@location(0) p: vec3f) -> @builtin(position) vec4f { return project(p); }
@fragment fn pathFragment() -> @location(0) vec4f { return vec4f(0.19, 0.96, 0.94, 1.0); }
`;

const normalise = v => {
    const length = Math.hypot(...v);
    return v.map(x => x / length);
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function waterMesh(land, triangles, size) {
    const grid = new Float32Array(land.length / 13 * 4);
    for (let v = 0, w = 0; v < land.length; v += 13, w += 4) {
        grid[w] = land[v];
        grid[w + 1] = land[v + 1] + Math.max(0, land[v + 3]);
        grid[w + 2] = land[v + 2];
        grid[w + 3] = land[v + 3];
    }
    const indices = new Uint32Array(triangles.length);
    const dryStages = new Float32Array(grid.length / 4).fill(NaN);
    function dryStage(index) {
        const cached = dryStages[index];
        if (Number.isFinite(cached)) return cached;
        const y = Math.floor(index / size), x = index - y * size;
        let weighted = 0, weights = 0;
        for (let j = Math.max(0, y - 1); j <= Math.min(size - 1, y + 1); j++) {
            for (let i = Math.max(0, x - 1); i <= Math.min(size - 1, x + 1); i++) {
                const offset = (j * size + i) * 4;
                if (grid[offset + 3] <= 0) continue;
                const w = 1 / Math.hypot(x - i, y - j);
                weighted += grid[offset + 1] * w;
                weights += w;
            }
        }
        dryStages[index] = weighted / weights;
        return dryStages[index];
    }
    const banks = [];
    let count = 0;
    for (let k = 0; k < triangles.length; k += 3) {
        const a = triangles[k], b = triangles[k + 1], c = triangles[k + 2];
        const da = grid[4*a + 3], db = grid[4*b + 3], dc = grid[4*c + 3];
        const wet = Number(da > 0) + Number(db > 0) + Number(dc > 0);
        if (wet === 0) continue;
        if (wet === 3) {
            indices[count++] = a;
            indices[count++] = b;
            indices[count++] = c;
            continue;
        }
        const tri = [4*a, 4*b, 4*c];
        const stage = v => grid[v + 3] > 0 ? grid[v + 1] : dryStage(v / 4);
        const depth = v => grid[v + 3] > 0 ? grid[v + 3] : Math.min(-0.08, stage(v) - grid[v + 1]);
        const point = v => [grid[v], grid[v + 1], grid[v + 2], grid[v + 3]];
        const clipped = [];
        for (let j = 0; j < 3; j++) {
            const u = tri[j], v = tri[(j + 1) % 3];
            const du = depth(u), dv = depth(v);
            if (du > 0) clipped.push(point(u));
            if ((du > 0) === (dv > 0)) continue;
            const t = du / (du - dv);
            const y = stage(u) * (1 - t) + stage(v) * t;
            clipped.push([grid[u] * (1 - t) + grid[v] * t, y, grid[u + 2] * (1 - t) + grid[v + 2] * t, 0]);
        }
        banks.push(...clipped[0], ...clipped[1], ...clipped[2]);
        if (clipped.length === 4) banks.push(...clipped[0], ...clipped[2], ...clipped[3]);
    }
    return { grid, indices: indices.subarray(0, count), banks: new Float32Array(banks) };
}

function mesh(study, heights) {
    const { size, spacing, halo, input, flow } = study;
    const n = size - halo * 2, half = (size - 1) / 2, vertices = new Float32Array(n ** 2 * 13);
    const triangles = new Uint32Array((n - 1) ** 2 * 6);
    let j = 0;
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            const i = (y + halo) * size + x + halo, at = i * INPUT_FLOATS;
            const i0 = y * n + x;
            const water = input.values[at + 2];
            const nx = (heights[i - 1] - heights[i + 1]) / (2 * spacing);
            const nz = (heights[i - size] - heights[i + size]) / (2 * spacing);
            vertices.set([(x + halo - half) * spacing, heights[i], (y + halo - half) * spacing,
                water > NO_WATER ? water - heights[i] : -1, nx, 1, nz,
                input.values[at + 14], input.values[at + 13], input.values[at + 6],
                ...STYLE_COLORS[input.style[i]]], i0 * 13);
            if (x + 1 < n && y + 1 < n) {
                triangles.set([i0, i0 + n, i0 + 1, i0 + 1, i0 + n, i0 + n + 1], j);
                j += 6;
            }
        }
    }
    const paths = [];
    for (const path of flow.paths) {
        if (path.q < 0.42) continue;
        const points = [[path.ax, path.ay], [path.bx, path.by]];
        const line = [];
        for (const [x, y] of points) {
            const sx = (x - input.originM) / spacing, sy = (y - input.originM) / spacing;
            const ix = Math.floor(sx), iy = Math.floor(sy);
            if (ix < halo || iy < halo || ix >= size - halo - 1 || iy >= size - halo - 1) break;
            const a = sy - iy, b = sx - ix, k = iy * size + ix;
            if (input.values[k * INPUT_FLOATS + 2] > NO_WATER) break;
            const h = (heights[k] * (1 - b) + heights[k + 1] * b) * (1 - a) +
                (heights[k + size] * (1 - b) + heights[k + size + 1] * b) * a;
            line.push(x - flow.offsetM, h + 3.3, y - flow.offsetM);
        }
        if (line.length === 6) paths.push(...line);
    }
    return { vertices, triangles, paths: new Float32Array(paths) };
}

export async function makeValleyRenderer(device, biome, radius) {
    const format = navigator.gpu.getPreferredCanvasFormat();
    const ground = await createGroundMaterials(device, { size: 512, reliefSize: 1024 });
    const code = cameraCode + buildGroundSurfaceWGSL({
        faceSizeMeters: radius * 2, close: true, farTier: true, biomeLandscape: biome,
    }) + renderCode;
    const module = device.createShaderModule({ label: 'Valley production ground material', code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(m => m.type === 'error');
    if (errors.length) throw new Error(errors.map(e => `${e.lineNum} ${e.message}`).join('\n'));
    const group = device.createBindGroupLayout({
        entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [group] });
    const create = (entry, fragment, topology, buffers, depthWriteEnabled) => device.createRenderPipelineAsync({
        layout, vertex: { module, entryPoint: entry, buffers }, fragment: { module, entryPoint: fragment, targets: [{ format }] },
        primitive: { topology, cullMode: 'none' },
        depthStencil: { format: 'depth24plus', depthWriteEnabled, depthCompare: 'less-equal' },
    });
    const [land, channels, water] = await Promise.all([
        create('terrainVertex', 'terrainFragment', 'triangle-list', [{
            arrayStride: 52, attributes: [0, 16, 28, 40].map((offset, shaderLocation) => ({
                offset, shaderLocation, format: shaderLocation === 0 ? 'float32x4' : 'float32x3',
            })),
        }], true),
        create('pathVertex', 'pathFragment', 'line-list', [{
            arrayStride: 12, attributes: [{ offset: 0, shaderLocation: 0, format: 'float32x3' }],
        }], false),
        create('waterVertex', 'waterFragment', 'triangle-list', [{
            arrayStride: 16, attributes: [{ offset: 0, shaderLocation: 0, format: 'float32x4' }],
        }], false),
    ]);
    return function viewport(canvas) {
        const context = canvas.getContext('webgpu');
        context.configure({ device, format, alphaMode: 'opaque' });
        const uniform = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const bind = device.createBindGroup({
            layout: group, entries: [{ buffer: uniform }, ground.albedoView, ground.surfaceView, ground.sampler, ground.wideSampler]
                .map((resource, binding) => ({ binding, resource })),
        });
        let vertices, triangles, paths, surface, wetTriangles, banks;
        let count = 0, lines = 0, wetCount = 0, bankCount = 0, depth;
        return {
            set(study, heights) {
                const result = mesh(study, heights);
                const shore = waterMesh(result.vertices, result.triangles, study.size - study.halo * 2);
                for (const b of [vertices, triangles, paths, surface, wetTriangles, banks]) b?.destroy();
                vertices = upload(device, result.vertices, GPUBufferUsage.VERTEX);
                triangles = upload(device, result.triangles, GPUBufferUsage.INDEX);
                paths = result.paths.length ? upload(device, result.paths, GPUBufferUsage.VERTEX) : null;
                surface = shore.indices.length ? upload(device, shore.grid, GPUBufferUsage.VERTEX) : null;
                wetTriangles = shore.indices.length ? upload(device, shore.indices, GPUBufferUsage.INDEX) : null;
                banks = shore.banks.length ? upload(device, shore.banks, GPUBufferUsage.VERTEX) : null;
                wetCount = shore.indices.length;
                bankCount = shore.banks.length / 4;
                count = result.triangles.length;
                lines = result.paths.length / 3;
            },
            render(view) {
                if (!vertices) return;
                const scale = Math.min(devicePixelRatio, 1.75);
                const w = Math.round(canvas.clientWidth * scale), h = Math.round(canvas.clientHeight * scale);
                if (!w || !h) return;
                if (!depth || canvas.width !== w || canvas.height !== h) {
                    canvas.width = w;
                    canvas.height = h;
                    depth?.destroy();
                    depth = device.createTexture({
                        size: [w, h], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT,
                    });
                }
                const flat = view.overhead || view.material === 2;
                const direction = [Math.sin(view.yaw), 0, Math.cos(view.yaw)];
                const origin = view.focus ?? [0,0,0];
                const eye = flat ? [origin[0], 6650, origin[2]] : [
                    origin[0] + direction[0] * view.range, view.eyeHeight, origin[2] + direction[2] * view.range,
                ];
                const forward = flat ? [0, -1, 0] : normalise(origin.map((v, i) => v - eye[i]));
                const right = flat ? [1, 0, 0] : normalise(cross(forward, [0, 1, 0]));
                const up = flat ? [0, 0, -1] : normalise(cross(right, forward));
                const s = flat ? 2 / view.mapWidth : 1.56;
                const light = normalise([-0.56, 0.68, -0.40]);
                const sx = flat ? s : s * h / w, sy = flat ? s * w / h : s;
                device.queue.writeBuffer(uniform, 0, new Float32Array([
                    ...eye, 0, ...right, 0, ...up, 0, ...forward, 0,
                    sx, sy, Number(flat), view.material, ...light, Number(view.water),
                ]));
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginRenderPass({
                    colorAttachments: [{
                        view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store',
                        clearValue: { r: 0.58, g: 0.67, b: 0.71, a: 1 },
                    }],
                    depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
                });
                pass.setPipeline(land);
                pass.setBindGroup(0, bind);
                pass.setVertexBuffer(0, vertices);
                pass.setIndexBuffer(triangles, 'uint32');
                pass.drawIndexed(count);
                if (view.water && view.material < 2 && (wetTriangles || banks)) {
                    pass.setPipeline(water);
                    if (wetTriangles) {
                        pass.setVertexBuffer(0, surface);
                        pass.setIndexBuffer(wetTriangles, 'uint32');
                        pass.drawIndexed(wetCount);
                    }
                    if (banks) {
                        pass.setVertexBuffer(0, banks);
                        pass.draw(bankCount);
                    }
                }
                if (view.paths && paths) {
                    pass.setPipeline(channels);
                    pass.setVertexBuffer(0, paths);
                    pass.draw(lines);
                }
                pass.end();
                device.queue.submit([encoder.finish()]);
            },
        };
    };
}
