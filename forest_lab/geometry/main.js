import { buildGround, buildConifer, instances, terrainHeight } from './geometry.js';
import { wgsl } from './shader.js';

const canvas = document.querySelector('#canvas'), status = document.querySelector('#status'), select = document.querySelector('#view');
const sub = (a,b) => a.map((v,i) => v-b[i]);
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const unit = a => { const len=Math.hypot(...a); return a.map(v=>v/len); };
const eye = (x,z) => [x, terrainHeight(x,z)+1.7,z];
const poses = {
    ground: { eye: eye(1,-7), target: [5,13,50] },
    edge: { eye: eye(-55,-40), target: [-4,8,35] },
    aerial: { eye: [-60,95,-110], target: [0,5,15] },
};
const p = new URLSearchParams(location.search);
if (poses[p.get('view')]) select.value=p.get('view');

async function start() {
    if (!navigator.gpu) throw new Error('WebGPU is unavailable');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No WebGPU adapter');
    const device = await adapter.requestDevice();
    const errors=[];
    device.addEventListener('uncapturederror', e=>{ errors.push(e.error.message); status.textContent=e.error.message; });
    const ctx=canvas.getContext('webgpu'), format=navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({device,format,alphaMode:'opaque'});
    const module=device.createShaderModule({code:wgsl});
    const messages=(await module.getCompilationInfo()).messages.filter(x=>x.type==='error');
    if(messages.length) throw new Error(messages.map(x=>`${x.lineNum}: ${x.message}`).join('\n'));
    const vertexBuffers=[
        {arrayStride:40,attributes:[{shaderLocation:0,offset:0,format:'float32x3'},{shaderLocation:1,offset:12,format:'float32x3'},
            {shaderLocation:2,offset:24,format:'float32x3'},{shaderLocation:3,offset:36,format:'float32'}]},
        {arrayStride:32,stepMode:'instance',attributes:[{shaderLocation:4,offset:0,format:'float32x4'},{shaderLocation:5,offset:16,format:'float32x4'}]},
    ];
    const shadowPipeline=await device.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'shadowVS',buffers:vertexBuffers},
        primitive:{topology:'triangle-list',cullMode:'none'},depthStencil:{format:'depth32float',depthWriteEnabled:true,depthCompare:'less',depthBias:2,depthBiasSlopeScale:1}});
    const scenePipeline=await device.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'sceneVS',buffers:vertexBuffers},
        fragment:{module,entryPoint:'sceneFS',targets:[{format}]},primitive:{topology:'triangle-list',cullMode:'none'},
        multisample:{count:4},depthStencil:{format:'depth24plus',depthWriteEnabled:true,depthCompare:'less'}});
    const uniforms=device.createBuffer({size:112,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    const shadowTex=device.createTexture({size:[2048,2048],format:'depth32float',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});
    const shadowView=shadowTex.createView(), sampler=device.createSampler({compare:'less-equal',magFilter:'linear',minFilter:'linear'});
    const shadowGroup=device.createBindGroup({layout:shadowPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:uniforms}}]});
    const sceneGroup=device.createBindGroup({layout:scenePipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:uniforms}},
        {binding:1,resource:shadowView},{binding:2,resource:sampler}]});
    function buffer(data,usage){const b=device.createBuffer({size:data.byteLength,usage,mappedAtCreation:true});new Float32Array(b.getMappedRange()).set(data);b.unmap();return b;}
    const geometry=[
        [buildGround(),new Float32Array([0,0,0,1,1,0,1,0])],
        [buildConifer(731,false),instances(200,10,110,.66,.82,1.2)],
        [buildConifer(990,true),instances(881,13,110,.50,.85,1.2)],
    ].map(([vertices,objects])=>({vertices:buffer(vertices,GPUBufferUsage.VERTEX),objects:buffer(objects,GPUBufferUsage.VERTEX),
        vertexCount:vertices.length/10,count:objects.length/8}));
    let depth=null, color=null;
    function draw() {
        const width=Math.max(1,Math.floor(innerWidth*Math.min(devicePixelRatio,1))), height=Math.max(1,Math.floor(innerHeight*Math.min(devicePixelRatio,1)));
        if (canvas.width!==width||canvas.height!==height) {
            canvas.width=width;canvas.height=height;depth?.destroy();color?.destroy();
            depth=device.createTexture({size:[width,height],sampleCount:4,format:'depth24plus',usage:GPUTextureUsage.RENDER_ATTACHMENT});
            color=device.createTexture({size:[width,height],sampleCount:4,format,usage:GPUTextureUsage.RENDER_ATTACHMENT});
        }
        const pose=poses[select.value],forward=unit(sub(pose.target,pose.eye)),right=unit(cross(forward,[0,1,0])),up=cross(right,forward);
        const sun=unit([.4,.8,-.5]), center=[pose.eye[0]+forward[0]*35,0,pose.eye[2]+forward[2]*35];
        const values=new Float32Array([...pose.eye,1,...right,0,...up,0,...forward,0,...sun,0,1.65,width/height,0,0,...center,85]);
        device.queue.writeBuffer(uniforms,0,values);
        const encoder=device.createCommandEncoder({label:'Forest geometry control'});
        const shadow=encoder.beginRenderPass({label:'Forest geometry shadow',colorAttachments:[],depthStencilAttachment:{view:shadowView,depthClearValue:1,depthLoadOp:'clear',depthStoreOp:'store'}});
        shadow.setPipeline(shadowPipeline);shadow.setBindGroup(0,shadowGroup);
        for(const g of geometry.slice(1)){shadow.setVertexBuffer(0,g.vertices);shadow.setVertexBuffer(1,g.objects);shadow.draw(g.vertexCount,g.count);}shadow.end();
        const scene=encoder.beginRenderPass({label:'Forest geometry scene',colorAttachments:[{view:color.createView(),resolveTarget:ctx.getCurrentTexture().createView(),loadOp:'clear',storeOp:'discard',clearValue:[.38,.5,.54,1]}],
            depthStencilAttachment:{view:depth.createView(),depthClearValue:1,depthLoadOp:'clear',depthStoreOp:'store'}});
        scene.setPipeline(scenePipeline);scene.setBindGroup(0,sceneGroup);
        for(const g of geometry){scene.setVertexBuffer(0,g.vertices);scene.setVertexBuffer(1,g.objects);scene.draw(g.vertexCount,g.count);}scene.end();
        device.queue.submit([encoder.finish()]);
    }
    addEventListener('resize',draw);select.addEventListener('input',draw);draw();
    status.textContent=`${geometry[1].count+geometry[2].count} trees · procedural polygons · test only`;
    window.forestGeometryLab={device,draw,errors,geometry};
}
start().catch(e=>{status.textContent=e.message;console.error(e);});
