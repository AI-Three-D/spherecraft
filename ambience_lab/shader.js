export const wgsl = /* wgsl */`
struct Uniforms {
    camera: vec4f, right: vec4f, up: vec4f, forward: vec4f,
    sun: vec4f, screen: vec4f, lightCenter: vec4f, haze: vec4f, life: vec4f,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var shadowMap: texture_depth_2d;
@group(0) @binding(2) var shadowSampler: sampler_comparison;
struct VertexInput {
    @location(0) p: vec3f, @location(1) n: vec3f, @location(2) color: vec3f, @location(3) material: f32,
    @location(4) instance: vec4f, @location(5) rotation: vec4f,
}
struct VertexOutput {
    @builtin(position) pos: vec4f, @location(0) world: vec3f, @location(1) normal: vec3f,
    @location(2) color: vec3f, @location(3) material: f32,
}
fn transform(p: vec3f, inst: vec4f, rot: vec4f) -> vec3f {
    return vec3f(p.x*rot.x-p.z*rot.y,p.y,p.x*rot.y+p.z*rot.x)*inst.w+inst.xyz;
}
fn rotate(n: vec3f, r: vec4f) -> vec3f { return vec3f(n.x*r.x-n.z*r.y,n.y,n.x*r.y+n.z*r.x); }
fn lightPos(p: vec3f) -> vec3f {
    let s = normalize(u.sun.xyz);
    let right = normalize(cross(vec3f(0,1,0),s));
    let up = cross(s,right);
    let rel = p-u.lightCenter.xyz;
    return vec3f(dot(rel,right)/u.lightCenter.w, dot(rel,up)/u.lightCenter.w, 0.5-dot(rel,s)/300.0);
}
@vertex fn shadowVS(i: VertexInput) -> @builtin(position) vec4f {
    return vec4f(lightPos(transform(i.p,i.instance,i.rotation)),1.0);
}
@vertex fn sceneVS(i: VertexInput) -> VertexOutput {
    var o: VertexOutput;
    o.world = transform(i.p,i.instance,i.rotation);
    o.normal = rotate(i.n,i.rotation);
    o.color = i.color*i.rotation.z;
    o.material = i.material;
    let r = o.world-u.camera.xyz;
    let depth = dot(r,u.forward.xyz);
    let near = 0.12; let far = 600.0;
    o.pos = vec4f(dot(r,u.right.xyz)*u.screen.x/u.screen.y, dot(r,u.up.xyz)*u.screen.x,
                  far/(far-near)*depth-near*far/(far-near),depth);
    return o;
}
fn hash(p: vec2f) -> f32 {
    return fract(sin(dot(floor(p),vec2f(127.1,311.7)))*43758.5453);
}
fn noise(p: vec2f) -> f32 {
    let cell=floor(p);let f=fract(p);let w=f*f*(3.0-2.0*f);
    return mix(mix(hash(cell),hash(cell+vec2f(1,0)),w.x),mix(hash(cell+vec2f(0,1)),hash(cell+vec2f(1,1)),w.x),w.y);
}
@fragment fn sceneFS(i: VertexOutput, @builtin(front_facing) front: bool) -> @location(0) vec4f {
    var n = normalize(i.normal);
    if (!front) { n = -n; }
    let sun = normalize(u.sun.xyz);
    let lp = lightPos(i.world); let uv = vec2f(lp.x*0.5+0.5,0.5-lp.y*0.5);
    var shadow = 1.0;
    if (all(uv>vec2f(0.0)) && all(uv<vec2f(1.0)) && lp.z>0.0 && lp.z<1.0) {
        shadow = textureSampleCompareLevel(shadowMap,shadowSampler,uv,lp.z-0.0008);
    }
    let diffuse = max(dot(n,sun),0.0);
    let backlight = select(0.0, pow(max(dot(-n,sun),0.0),1.4)*0.25, i.material>0.5);
    var color = i.color;
    if (i.material < 0.5 && n.y > .7) {
        let moss = noise(i.world.xz*.35)*.65+noise(i.world.xz*1.4)*.35;
        color = mix(color*vec3f(.64,.68,.5),color*vec3f(1.2,1.2,.8),moss);
        color *= 0.8+0.35*noise(i.world.xz*5.0);
    } else if (i.material < 0.5) {
        let bark = noise(vec2f((i.world.x+i.world.z)*3.0,i.world.y*.28));
        let fine = noise(vec2f((i.world.x-i.world.z)*10.0,i.world.y*1.4));
        color *= .55 + .6*bark + .22*fine;
    }
    if (i.material < .5 && n.y > .7 && i.world.x < -15.0) {
        color = mix(vec3f(.30,.34,.12), vec3f(.52,.46,.30), (1.0-smoothstep(-95.0,-70.0,i.world.x)));
    }
    if (i.material > 1.5 && i.material < 2.5) { color = vec3f(.12,.29,.34); }
    let lit = color * (vec3f(.12,.16,.14) + vec3f(1.15,.85,.54)*(diffuse+backlight)*shadow);
    let distance = length(i.world-u.camera.xyz);
    let fog = 1.0-exp(-distance*.0015);
    let base = mix(lit,vec3f(.54,.65,.66),fog);
    // Approximate forest influence at the sample, fading across the synthetic edge.
    let forest = smoothstep(-65.0,-15.0,i.world.x);
    let local = select(1.0,forest,u.haze.w < 0.0);
    var density = abs(u.haze.w);
    if (u.screen.z > 1.5) {
        // Broad, slow variations, not a visible noise overlay.
        let variation = noise(i.world.xz * .012 + vec2f(u.life.x * .002, 0.0));
        let ground = 1.0 - smoothstep(2.0, 25.0, max(0.0, i.world.y));
        density *= mix(.85, 1.25, variation) * mix(.75, 1.15, ground);
    }
    let amount = (1.0-exp(-distance*density)) * local;
    return vec4f(pow(mix(base,u.haze.rgb,amount),vec3f(1.0/2.2)),1.0);
}
`;
