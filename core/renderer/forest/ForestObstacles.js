// Trunks into the obstacle table (core/world/ecology/ObstacleCells.js, priority TREES): the ground layer's plants and
// props keep clear of them. Each cell made evaluates the same camera-independent tree decision the placement uses
// (forestTreeAt), so a trunk disc stands exactly where the tree is drawn.
import { ECOLOGY_LATTICE_WGSL } from '../../world/ecology/ecologyLattice.wgsl.js';
import { buildDrawnGroundWGSL } from '../../world/ecology/drawnGround.wgsl.js';
import { buildEcologyReadWGSL } from '../../world/ecology/ecologyField.wgsl.js';
import { OBSTACLE_KINDS, OBSTACLE_PRIORITY, buildObstacleAppendWGSL } from '../../world/ecology/obstacles.wgsl.js';
import { buildForestFieldWGSL } from '../../world/forest/forestField.wgsl.js';
import { buildForestTreeWGSL } from './forestPlace.wgsl.js';

export function buildForestTrunksWGSL({ field, speciesUnderstory, variants }) {
    return /* wgsl */`${ECOLOGY_LATTICE_WGSL}
${buildForestFieldWGSL(field)}
${buildObstacleAppendWGSL({ frame: [0, 0], headers: [0, 1], staging: [0, 2] })}
@group(0) @binding(3) var<storage, read> jobs: array<vec4<u32>>;
${buildDrawnGroundWGSL({ frame: [1, 0], loaded: [1, 1], visible: [1, 2], height: [1, 3] })}
${buildEcologyReadWGSL({ a: [1, 4], b: [1, 5], layers: [1, 6], withPatch: true })}
@group(1) @binding(7) var<storage, read> stands: array<vec4<u32>>;
@group(1) @binding(8) var<storage, read> archetypes: array<vec4<f32>>;
struct TrunkFrame { params: vec4<f32> };  // density scale, planet radius, unused x2
@group(1) @binding(9) var<uniform> trunkFrame: TrunkFrame;
${buildForestTreeWGSL({ speciesUnderstory, variants })}
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) t: u32) {
    if (wg.x >= obstacleFrame.counts.w) { return; }
    let job = jobs[wg.x];
    let level = obstacleFrame.counts.x;
    let patchLevel = ground.tables.y + GROUND_LEVELS;
    if (patchLevel <= level + 1u) { return; }
    let s = patchLevel - level;
    let n = 1u << (s - 1u);
    let origin = vec2<u32>(job.z, job.w) << vec2<u32>(s);
    for (var i = t; i < n * n * 2u; i += 256u) {
        let ci = i >> 1u;
        let cell = vec2<u32>(job.z * n + ci % n, job.w * n + ci / n);
        let tree = forestTreeAt(job.y, cell, i & 1u, patchLevel, trunkFrame.params.y, trunkFrame.params.x);
        if (!tree.ok) { continue; }
        let trunk = archetypes[tree.archetype * 2u + 1u].x * tree.scale * 1.3;
        let inCell = (vec2<f32>(tree.c.patchCoord - origin) + tree.c.fraction) / f32(1u << s);
        obstacleAppend(job.x, obstacleRecord(tree.c.id.x, inCell, trunk, tree.height, ${OBSTACLE_KINDS.TRUNK}u, 0u, ${OBSTACLE_PRIORITY.TREES}u));
    }
}
`;
}

/** A writer for ObstacleCells.addWriter, reading the forest's ground frame, stands and archetypes. */
export async function createForestObstacleWriter({ device, obstacles, forest, ecology, tileManager, speciesUnderstory, variants }) {
    const code = buildForestTrunksWGSL({ field: forest.fieldConfig, speciesUnderstory, variants });
    const module = device.createShaderModule({ label: 'Forest trunks', code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(m => m.type === 'error');
    if (errors.length) throw new Error(errors.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
    const C = GPUShaderStage.COMPUTE;
    const b = (binding, rest) => ({ binding, visibility: C, ...rest });
    const ro = { buffer: { type: 'read-only-storage' } };
    const array = sampleType => ({ texture: { sampleType, viewDimension: '2d-array' } });
    const layout = device.createBindGroupLayout({ label: 'Forest trunks', entries: [
        b(0, { buffer: { type: 'uniform' } }), b(1, ro), b(2, ro), b(3, array('unfilterable-float')), b(4, array('float')), b(5, array('uint')),
        b(6, ro), b(7, ro), b(8, ro), b(9, { buffer: { type: 'uniform' } })] });
    const pipeline = await device.createComputePipelineAsync({ label: 'Forest trunks',
        layout: device.createPipelineLayout({ bindGroupLayouts: [obstacles.appendLayout, layout] }), compute: { module, entryPoint: 'main' } });
    const params = device.createBuffer({ label: 'Forest trunks frame', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(params, 0, new Float32Array([forest.config.density, forest.planetConfig.radius, 0, 0]));
    let group = null, key = null, lastVersion = -1, lastInvalidate = 0;
    return {
        name: 'forest trunks', priority: OBSTACLE_PRIORITY.TREES,
        /** Cells made before the ecology field had their tiles miss trees: remade (at most once a second) as it fills. */
        refresh(now = performance.now()) {
            const v = ecology.version();
            if (v !== lastVersion && now - lastInvalidate > 1000) { lastVersion = v; lastInvalidate = now; obstacles.invalidate(); }
        },
        encode(encoder, ctx) {
            if (!ctx.cells.length || !forest._ready || !forest._groundFrame?.faces) return;
            const height = tileManager.getArrayTextures()?.height?._gpuTexture?.view;
            if (!height) return;
            const resources = [...forest._groundFrame.resources(tileManager.quadtreeGPU, height), ...ecology.resources,
                { buffer: forest._stands }, { buffer: forest.assets.archetypeTable }, { buffer: params }];
            const k = resources.map(r => r?.buffer ?? r);
            if (!key || key.some((x, i) => x !== k[i])) {
                key = k;
                group = device.createBindGroup({ layout, entries: resources.map((resource, binding) => ({ binding, resource })) });
            }
            const pass = encoder.beginComputePass({ label: 'Forest trunks' });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, ctx.appendGroup);
            pass.setBindGroup(1, group);
            pass.dispatchWorkgroups(ctx.cells.length);
            pass.end();
        },
        destroy() { params.destroy(); },
    };
}
