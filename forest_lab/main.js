import { shader } from './shader.js';

const canvas = document.querySelector('#canvas');
const status = document.querySelector('#status');
const coverage = document.querySelector('#coverage');
const sun = document.querySelector('#sun');
const view = document.querySelector('#view');
const mode = document.querySelector('#mode');
const params = new URLSearchParams(location.search);
if (['aerial', 'ridge', 'ground'].includes(params.get('view'))) view.value = params.get('view');

async function main() {
    if (!navigator.gpu) throw new Error('WebGPU is unavailable');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No WebGPU adapter');
    const device = await adapter.requestDevice();
    const gpuErrors = [];
    device.addEventListener('uncapturederror', e => { gpuErrors.push(e.error.message); status.textContent = e.error.message; });
    device.lost.then(info => { gpuErrors.push(`Device lost: ${info.message}`); });
    const ctx = canvas.getContext('webgpu'), format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: 'opaque' });
    const module = device.createShaderModule({ code: shader });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(m => m.type === 'error');
    if (errors.length) throw new Error(errors.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
    const pipeline = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format }] }, primitive: { topology: 'triangle-list' } });
    const buffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] });
    function draw() {
        const width = Math.max(1, Math.floor(innerWidth * Math.min(devicePixelRatio, 1)));
        const height = Math.max(1, Math.floor(innerHeight * Math.min(devicePixelRatio, 1)));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        document.querySelector('#coverageValue').textContent = `${coverage.value}%`;
        document.querySelector('#sunValue').textContent = `${sun.value}°`;
        const viewIndex = { aerial: 0, ridge: 1, ground: 2 }[view.value];
        device.queue.writeBuffer(buffer, 0, new Float32Array([canvas.width, canvas.height, coverage.value / 100, sun.value * Math.PI / 180, viewIndex, mode.value === 'volume' ? 1 : 0, 0, 0]));
        const encoder = device.createCommandEncoder({ label: 'Forest lab frame' });
        const pass = encoder.beginRenderPass({ label: 'Forest lab', colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
        pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end();
        device.queue.submit([encoder.finish()]);
    }
    for (const input of [view, mode, coverage, sun]) input.addEventListener('input', draw);
    addEventListener('resize', draw);
    draw();
    status.textContent = 'Analytic test • no temporal filtering or game integration';
    window.forestLab = { draw, device, gpuErrors, adapterInfo: { vendor: adapter.info?.vendor, architecture: adapter.info?.architecture } };
}
main().catch(e => { status.textContent = e.message; console.error(e); });
