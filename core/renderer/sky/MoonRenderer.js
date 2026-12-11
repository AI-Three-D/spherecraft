// js/renderer/sky/MoonRenderer.js

import { Vector3, Matrix4, Color } from '../../../shared/math/index.js';
import { Geometry } from '../resources/geometry.js';
import { Material } from '../resources/material.js';
import { Texture } from '../resources/texture.js';

function elevationVisible(elevation, diameter, horizonElevation = 0) {
    return (elevation ?? 0) > horizonElevation - Math.max(0.0145, diameter * 0.5);
}

/**
 * MoonRenderer - Renders the moon disc in the sky with proper phase illumination.
 * 
 * Similar to StarRenderer but with phase-based illumination to show
 * crescent, quarter, gibbous, and full moon states.
 */
export class MoonRenderer {
    constructor(backend) {
        this.backend = backend;
        this.enabled = true;
        this.visible = false;
        this.opacity = 0;
        
        // Moon properties (updated each frame)
        this.direction = new Vector3(0, 0.5, 0.5).normalize();
        this.angularDiameter = 0.009; // ~0.52 degrees in radians (Earth's moon)
        this.angularDiameterScale = 1; // Artistic scale, independent of the moon's orbit and lighting.
        this.phase = 0.5; // 0 = new, 0.5 = full, 1 = new again
        this.illumination = 1.0; // 0-1 brightness based on phase
        this.color = new Color(0.9, 0.92, 0.98); // Slightly cool white
        this.intensity = 0.3; // Base intensity (modified by illumination)
        
        // Internal
        this._geometry = null;
        this._material = null;
        this._initialized = false;
    }

    async initialize() {
        if (this._initialized) return;

        this._geometry = this._createFullscreenTriangle();
        const response = await fetch(new URL('../../../assets/sky/lroc_color_2k.jpg', import.meta.url));
        if (!response.ok) throw new Error('Failed to load lunar surface texture');
        const image = await createImageBitmap(await response.blob());
        this._texture = new Texture({ image, width: image.width, height: image.height, generateMipmaps: false });

        const vertexShader = this._getMoonVertexWGSL();
        const fragmentShader = this._getMoonFragmentWGSL();

        this._material = new Material({
            name: 'MoonRenderer',
            vertexShader,
            fragmentShader,
            bindGroupLayoutSpec: [
                {
                    label: 'MoonUniforms',
                    entries: [
                        { binding: 0, visibility: 'vertex|fragment', buffer: { type: 'uniform' }, name: 'moonUniforms' },
                        { binding: 1, visibility: 'fragment', texture: { sampleType: 'float' }, name: 'moonTexture' },
                        { binding: 2, visibility: 'fragment', sampler: { type: 'filtering' }, name: 'moonSampler' }
                    ]
                }
            ],
            uniforms: {
                moonUniforms: { value: new Float32Array(36) },
                moonTexture: { value: this._texture },
                moonSampler: { value: 'linear' }
            },
            vertexLayout: [],
            depthTest: true,
            depthWrite: false,
            transparent: true,
            blending: 'normal',
            side: 'double'
        });

        if (this.backend.compileShader) {
            this.backend.compileShader(this._material);
        }

        this._initialized = true;
    }

    /**
     * Update moon state from star system.
     * @param {Object} camera - Camera with position, matrixWorldInverse, projectionMatrix
     * @param {Object} moonInfo - From StarSystem.getMoonInfo()
     * @param {Object} sunDirection - Sun direction for phase rendering
     * @returns {number} Moon visibility factor (0-1)
     */
    update(camera, moonInfo, sunDirection) {
        if (!moonInfo) {
            this.visible = false;
            this.opacity = 0;
            return 0;
        }
        
        this.direction.copy(moonInfo.direction);
        this.angularDiameter = (moonInfo.angularDiameter ?? 0.009) * Math.max(0.01, this.angularDiameterScale);
        this.phase = moonInfo.phase ?? 0.5;
        this.illumination = moonInfo.illumination ?? 1.0;
        
        // Moon is visible when above horizon
        this.visible = elevationVisible(moonInfo.elevation, this.angularDiameter, moonInfo.horizonElevation ?? 0) && this.illumination > 0.001;
        
        // Fade near horizon
        // Geometry occludes the disc at the horizon; do not fade it out above it.
        this.opacity = 1;
        
        // Store sun direction for phase rendering
        this._sunDirection = sunDirection ? sunDirection.clone().normalize() : new Vector3(0, 1, 0);
        
        return this.opacity;
    }

    /**
     * Render the moon disc.
     */
    render(camera) {
        if (!this._initialized || !this.visible || this.opacity < 0.01) return;

        const u = this._material.uniforms.moonUniforms.value;

        u[0] = this.direction.x;
        u[1] = this.direction.y;
        u[2] = this.direction.z;
        u[3] = this.angularDiameter;

        u[4] = this.phase;
        u[5] = this.illumination;
        u[6] = this.opacity;
        u[7] = this.intensity;

        u[8] = this.color.r;
        u[9] = this.color.g;
        u[10] = this.color.b;
        u[11] = 0;

        u[12] = this._sunDirection?.x ?? 0;
        u[13] = this._sunDirection?.y ?? 1;
        u[14] = this._sunDirection?.z ?? 0;
        u[15] = 0;

        // Rotation-only inverse view-projection (16 floats)
        const rotOnlyView = camera.matrixWorldInverse.clone();
        rotOnlyView.elements[12] = 0;
        rotOnlyView.elements[13] = 0;
        rotOnlyView.elements[14] = 0;
        const viewProj = new Matrix4().multiplyMatrices(
            camera.projectionMatrix, rotOnlyView
        );
        const invVP = viewProj.clone().invert();
        for (let i = 0; i < 16; i++) {
            u[16 + i] = invVP.elements[i];
        }

        // Project the centre normally, but use a screen-facing disc to avoid the
        // extreme stretching of a small celestial body at a wide-angle edge.
        const m = viewProj.elements, d = this.direction;
        const w = m[3] * d.x + m[7] * d.y + m[11] * d.z;
        if (w <= 0) return;
        u[32] = (m[0] * d.x + m[4] * d.y + m[8] * d.z) / w;
        u[33] = (m[1] * d.x + m[5] * d.y + m[9] * d.z) / w;
        const r = Math.tan(this.angularDiameter * 0.5);
        u[34] = Math.abs(camera.projectionMatrix.elements[0]) * r;
        u[35] = Math.abs(camera.projectionMatrix.elements[5]) * r;

        this.backend.draw(this._geometry, this._material);
    }

    // ==================== Shaders ====================

    _getMoonVertexWGSL() {
        return `
struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

@vertex
fn main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
    var output: VertexOutput;
    let positions = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(3.0, -1.0),
        vec2<f32>(-1.0, 3.0)
    );
    let pos = positions[vertexIndex];
    output.position = vec4<f32>(pos, 0.9998, 1.0); // Slightly in front of sky
    output.uv = pos * 0.5 + 0.5;
    return output;
}
`;
    }

    _getMoonFragmentWGSL() {
        return `
    struct MoonUniforms {
        direction: vec3<f32>,
        angularDiameter: f32,
        phase: f32,
        illumination: f32,
        opacity: f32,
        intensity: f32,
        color: vec3<f32>,
        _pad0: f32,
        sunDirection: vec3<f32>,
        _pad1: f32,
        invViewProj: mat4x4<f32>,
        discScreen: vec4<f32>,
    }
    
    @group(0) @binding(0) var<uniform> moon: MoonUniforms;
    @group(0) @binding(1) var moonTexture: texture_2d<f32>;
    @group(0) @binding(2) var moonSampler: sampler;
    
    const PI: f32 = 3.14159265359;
    
    fn getRayDirection(uv: vec2<f32>) -> vec3<f32> {
        let ndc = vec4<f32>(uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0, 1.0, 1.0);
        var worldDir = moon.invViewProj * ndc;
        worldDir = worldDir / worldDir.w;
        return normalize(worldDir.xyz);
    }
    
    fn hash(p: vec2<f32>) -> f32 {
        return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
    }
    fn noise(p: vec2<f32>) -> f32 {
        let i = floor(p);
        let f = fract(p);
        let w = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2<f32>(1.0, 0.0)), w.x),
                   mix(hash(i + vec2<f32>(0.0, 1.0)), hash(i + vec2<f32>(1.0, 1.0)), w.x), w.y);
    }
    @fragment
    fn main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
        let p = (uv * 2.0 - 1.0 - moon.discScreen.xy) / max(moon.discScreen.zw, vec2<f32>(0.00001));
        let d = length(p);
        let edge = max(fwidth(d), 0.001);
        let mask = 1.0 - smoothstep(1.0 - edge, 1.0 + edge, d);
        // A faint, compact atmospheric glow, attenuated with the lunar phase.
        let halo = exp(-max(d - 1.0, 0.0) * 2.4) * 0.012 * moon.illumination * (1.0 - mask);
        if (mask <= 0.0) { return vec4<f32>(moon.color * moon.intensity, halo * moon.opacity); }
        let z = sqrt(max(0.0, 1.0 - dot(p, p)));
        // Phase is independent of the apparent sun direction in game-time mode.
        let phaseAngle = moon.phase * 2.0 * PI;
        let normal = vec3<f32>(p, z);
        let light = vec3<f32>(sin(phaseAngle), 0.0, -cos(phaseAngle));
        let lit = smoothstep(-0.02, 0.02, dot(normal, light));
        let longitude = atan2(normal.x, normal.z);
        let latitude = asin(clamp(normal.y, -1.0, 1.0));
        let texUV = vec2<f32>(0.5 + longitude / (2.0 * PI), 0.5 - latitude / PI);
        let surface = textureSampleLevel(moonTexture, moonSampler, texUV, 0.0).rgb;
        let color = moon.color * moon.intensity * surface * lit;
        return vec4<f32>(color, mask * moon.opacity);
    }

    `;
    }
    _createFullscreenTriangle() {
        const geom = new Geometry();
        const positions = new Float32Array([
            -1, -1, 0,
             3, -1, 0,
            -1,  3, 0,
        ]);
        const normals = new Float32Array([
            0, 0, 1,
            0, 0, 1,
            0, 0, 1
        ]);
        const uvs = new Float32Array([
            0, 0,
            2, 0,
            0, 2
        ]);

        geom.setAttribute('position', positions, 3);
        geom.setAttribute('normal', normals, 3);
        geom.setAttribute('uv', uvs, 2);
        return geom;
    }

    dispose() {
        this._initialized = false;
        this._material = null;
        this._geometry = null;
        this._texture?._gpuTexture?.texture?.destroy();
        this._texture?.dispose();
    }
}
