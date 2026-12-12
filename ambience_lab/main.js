import { GpuPassTimer } from '../core/renderer/profiling/gpuPassTimer.js';
import { atmospheres, lifeThemes } from './themes.js';
import { buildGround, buildGrass, buildConifer, instances, terrainHeight } from './geometry.js';
import { wgsl } from './shader.js';

const canvas = document.querySelector('#canvas'), status = document.querySelector('#status'), select = document.querySelector('#view');
const atmosphere = document.querySelector('#atmosphere'), life = document.querySelector('#life'), intensity = document.querySelector('#intensity');
for (const [id, theme] of Object.entries(atmospheres)) atmosphere.add(new Option(theme.name, id));
for (const [id, theme] of Object.entries(lifeThemes)) life.add(new Option(theme.name, id));
const atmosphereQuality = document.querySelector('#atmosphere-quality'), lifeQuality = document.querySelector('#life-quality');
atmosphere.value='forest'; life.value='leaves';
const sub = (a,b) => a.map((v,i) => v-b[i]);
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const unit = a => { const len=Math.hypot(...a); return a.map(v=>v/len); };
const eye = (x,z) => [x, terrainHeight(x,z)+1.7,z];
const poses = {
    ground: { eye: eye(1,-7), target: [5,13,50] },
    edge: { eye: eye(-55,-40), target: [-4,8,35] },
    meadow: { eye: eye(-55,-35), target: [-55,2,30] },
    seaside: { eye: eye(-90,-30), target: [-130,1,20] },
    aerial: { eye: [-60,95,-110], target: [0,5,15] },
};
const p = new URLSearchParams(location.search);
if (poses[p.get('view')]) select.value=p.get('view');

async function start() {
    if (!navigator.gpu) throw new Error('WebGPU is unavailable');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No WebGPU adapter');
    const device = await adapter.requestDevice({requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : []});
    const timer = new GpuPassTimer(device);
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
    const uniforms=device.createBuffer({size:144,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    const shadowTex=device.createTexture({size:[2048,2048],format:'depth32float',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});
    const shadowView=shadowTex.createView(), sampler=device.createSampler({compare:'less-equal',magFilter:'linear',minFilter:'linear'});
    const shadowGroup=device.createBindGroup({layout:shadowPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:uniforms}}]});
    const sceneGroup=device.createBindGroup({layout:scenePipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:uniforms}},
        {binding:1,resource:shadowView},{binding:2,resource:sampler}]});
    function buffer(data,usage){const b=device.createBuffer({size:data.byteLength,usage,mappedAtCreation:true});new Float32Array(b.getMappedRange()).set(data);b.unmap();return b;}
    const geometry=[
        [buildGround(),new Float32Array([0,0,0,1,1,0,1,0])],
        [buildGrass(),new Float32Array([0,0,0,1,1,0,1,0])],
        [buildConifer(731,false),instances(200,10,110,.66,.82,1.2)],
        [buildConifer(990,true),instances(881,13,110,.50,.85,1.2)],
    ].map(([vertices,objects])=>({vertices:buffer(vertices,GPUBufferUsage.VERTEX),objects:buffer(objects,GPUBufferUsage.VERTEX),
        vertexCount:vertices.length/10,count:objects.length/8}));
    const particleModule = device.createShaderModule({code: particleWGSL});
    const particlePipeline = await device.createRenderPipelineAsync({layout:'auto', vertex:{module:particleModule,entryPoint:'vs'}, fragment:{module:particleModule,entryPoint:'fs',targets:[{format,blend:{color:{srcFactor:'src-alpha',dstFactor:'one-minus-src-alpha'},alpha:{srcFactor:'one',dstFactor:'one-minus-src-alpha'}}}]}, primitive:{topology:'triangle-list'},multisample:{count:4},depthStencil:{format:'depth24plus',depthWriteEnabled:false,depthCompare:'less'}});
    const particleGroup = device.createBindGroup({layout:particlePipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:uniforms}}]});
    let depth=null, color=null;
    let position=[...poses[select.value].eye], yaw=0, pitch=0, previous=performance.now();
    const keys=new Set();
    function setView() { const pose=poses[select.value]; position=[...pose.eye]; const d=unit(sub(pose.target,pose.eye)); yaw=Math.atan2(d[0],d[2]); pitch=Math.asin(d[1]); timer.reset(); }
    setView(); select.addEventListener('change',setView);
    for (const control of [atmosphere,life,intensity,atmosphereQuality,lifeQuality]) control.addEventListener('input',()=>timer.reset());
    addEventListener('keydown',e=>{ if (e.target.tagName !== 'INPUT' && e.target.tagName !== 'SELECT') keys.add(e.code); });
    addEventListener('keyup',e=>keys.delete(e.code)); addEventListener('blur',()=>keys.clear());
    canvas.addEventListener('click',()=>canvas.requestPointerLock());
    addEventListener('mousemove',e=>{if(document.pointerLockElement===canvas){yaw+=e.movementX*.002; pitch=Math.max(-1.45,Math.min(1.45,pitch-e.movementY*.002));}});
    function draw() {
        const width=Math.max(1,Math.floor(innerWidth*Math.min(devicePixelRatio,1))), height=Math.max(1,Math.floor(innerHeight*Math.min(devicePixelRatio,1)));
        if (canvas.width!==width||canvas.height!==height) {
            canvas.width=width;canvas.height=height;depth?.destroy();color?.destroy();
            depth=device.createTexture({size:[width,height],sampleCount:4,format:'depth24plus',usage:GPUTextureUsage.RENDER_ATTACHMENT});
            color=device.createTexture({size:[width,height],sampleCount:4,format,usage:GPUTextureUsage.RENDER_ATTACHMENT});
        }
        const now=performance.now(), dt=Math.min(.05,(now-previous)/1000); previous=now;
        const forward=[Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),Math.cos(yaw)*Math.cos(pitch)],right=unit(cross([0,1,0],forward)),up=cross(forward,right);
        const speed=(keys.has('ShiftLeft')?18:6)*dt;
        for(let i=0;i<3;i++) position[i]+=speed*((Number(keys.has('KeyW'))-Number(keys.has('KeyS')))*forward[i]+(Number(keys.has('KeyD'))-Number(keys.has('KeyA')))*right[i]);
        position[1]+=speed*(Number(keys.has('KeyE'))-Number(keys.has('KeyQ')));
        position[0]=Math.max(-145,Math.min(145,position[0])); position[2]=Math.max(-145,Math.min(145,position[2])); position[1]=Math.max(terrainHeight(position[0],position[2])+1,Math.min(110,position[1]));
        const pose={eye:position};
        const sun=unit([.4,.8,-.5]), center=[pose.eye[0]+forward[0]*35,0,pose.eye[2]+forward[2]*35];
        const values=new Float32Array([...pose.eye,1,...right,0,...up,0,...forward,0,...sun,0,1.65,width/height,Number(atmosphereQuality.value),0,...center,85,...atmospheres[atmosphere.value].color,atmospheres[atmosphere.value].density * Number(intensity.value) * Number(atmosphereQuality.value !== '0'), performance.now()/1000,lifeThemes[life.value].kind,lifeThemes[life.value].count,Number(intensity.value)]);
        device.queue.writeBuffer(uniforms,0,values);
        timer.beginFrame();
        const encoder=device.createCommandEncoder({label:'Forest geometry control'});
        const shadow=encoder.beginRenderPass({label:'Forest geometry shadow',colorAttachments:[],depthStencilAttachment:{view:shadowView,depthClearValue:1,depthLoadOp:'clear',depthStoreOp:'store'}});
        shadow.setPipeline(shadowPipeline);shadow.setBindGroup(0,shadowGroup);
        for(const g of geometry.slice(2)){shadow.setVertexBuffer(0,g.vertices);shadow.setVertexBuffer(1,g.objects);shadow.draw(g.vertexCount,g.count);}shadow.end();
        const scene=encoder.beginRenderPass({label:'Forest geometry scene',timestampWrites:timer.timestampWrites('scene'),colorAttachments:[{view:color.createView(),loadOp:'clear',storeOp:'store',clearValue:[.38,.5,.54,1]}],
            depthStencilAttachment:{view:depth.createView(),depthClearValue:1,depthLoadOp:'clear',depthStoreOp:'store'}});
        scene.setPipeline(scenePipeline);scene.setBindGroup(0,sceneGroup);
        for(const g of geometry){scene.setVertexBuffer(0,g.vertices);scene.setVertexBuffer(1,g.objects);scene.draw(g.vertexCount,g.count);}scene.end();
        const particles=encoder.beginRenderPass({label:'Ambient life',timestampWrites:timer.timestampWrites('life'),colorAttachments:[{view:color.createView(),resolveTarget:ctx.getCurrentTexture().createView(),loadOp:'load',storeOp:'discard'}],depthStencilAttachment:{view:depth.createView(),depthLoadOp:'load',depthStoreOp:'store'}});
        const lifeCount = lifeQuality.value === '0' ? 0 : Math.ceil(lifeThemes[life.value].count * (lifeQuality.value === '1' ? .4 : 1));
        if (lifeCount) { particles.setPipeline(particlePipeline); particles.setBindGroup(0,particleGroup); particles.draw(6,lifeCount); } particles.end();
        timer.resolve(encoder); device.queue.submit([encoder.finish()]); timer.collect();
        const stats=timer.stats(); status.textContent=timer.supported ? stats.map(x=>`${x.name}: ${x.avg.toFixed(3)} ms avg / ${x.p95.toFixed(3)} p95`).join(' · ') || 'Collecting GPU timings…' : 'GPU timestamps unavailable';
        requestAnimationFrame(draw);
    }
    draw();

    window.ambienceLab={device,timer,errors,geometry, adapterInfo: adapter.info ? {vendor:adapter.info.vendor, architecture:adapter.info.architecture, device:adapter.info.device, description:adapter.info.description} : null};
}


const particleWGSL = /* wgsl */`
struct Uniforms { camera:vec4f, right:vec4f, up:vec4f, forward:vec4f, sun:vec4f, screen:vec4f, lightCenter:vec4f, haze:vec4f, life:vec4f }
@group(0) @binding(0) var<uniform> u:Uniforms;
struct Out { @builtin(position) pos:vec4f, @location(0) uv:vec2f, @location(1) tint:vec4f, @location(2) kind:f32 }
fn rnd(x:f32)->f32 { return fract(sin(x*127.1)*43758.5453); }
@vertex fn vs(@builtin(vertex_index) v:u32,@builtin(instance_index) index:u32)->Out {
 var corners=array<vec2f,6>(vec2f(-1,-1),vec2f(1,-1),vec2f(-1,1),vec2f(-1,1),vec2f(1,-1),vec2f(1,1));
 let id=f32(index)+1.0; let kind=u.life.y; let bird=kind==2.0 || kind==3.0;
 let distance=select(8.0+rnd(id*3.0)*22.0,35.0+rnd(id*3.0)*65.0,bird);
 let side=(rnd(id*7.0)-0.5)*distance*1.6; let height=select((rnd(id*9.0)-0.35)*5.0,4.0+rnd(id*9.0)*12.0,bird);
 let drift=sin(u.life.x*0.25+id)*0.45; let fall=select(0.0,fract(u.life.x*0.025+rnd(id))*3.0,kind==1.0);
 let center=u.camera.xyz+u.forward.xyz*distance+u.right.xyz*(side+drift)+vec3f(0,height-fall,0);
 let rel=center-u.camera.xyz; let z=dot(rel,u.forward.xyz); let size=select(select(.045,.13,kind==1.0),.7,bird);
 let q=corners[v]; var o:Out; o.pos=vec4f((dot(rel,u.right.xyz)+q.x*size)*u.screen.x/u.screen.y,(dot(rel,u.up.xyz)+q.y*size)*u.screen.x,600.0/(600.0-0.12)*z-0.12*600.0/(600.0-0.12),z);
 o.uv=q; o.kind=kind; o.tint=select(vec4f(.66,.65,.42,.46),vec4f(.12,.14,.13,.55),bird); return o;
}
@fragment fn fs(i:Out)->@location(0) vec4f {
 var shape=1.0-smoothstep(.35,1.0,length(i.uv));
 if (i.kind==1.0) { shape=1.0-smoothstep(.7,1.0,length(i.uv*vec2f(1.0,2.0))); }
 if (i.kind==2.0 || i.kind==3.0) {
     let wing=abs(i.uv.y - abs(i.uv.x)*(.25+.16*sin(u.life.x*4.0)));
     shape=(1.0-smoothstep(.07,.18,wing))*(1.0-smoothstep(.75,1.0,abs(i.uv.x)));
 }
 return vec4f(i.tint.rgb,i.tint.a*shape*u.life.w);
}
`;

start().catch(e=>{status.textContent=e.message;console.error(e);});
