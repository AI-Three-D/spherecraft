const vertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 surface;
uniform vec3 right, up, forward;
uniform vec2 scale;
uniform float elevation, focus;
uniform bool waterOn;
out vec3 p, n, info;
out float shadeDistance;
void main() {
    p = position; n = normal; info = surface;
    vec3 q = vec3(position.x, (position.y - focus) * elevation, position.z);
    if (waterOn) q.y += max(0.0, surface.x) * elevation;
    float depth = dot(q, forward);
    shadeDistance = depth;
    gl_Position = vec4(dot(q, right) * scale.x, (dot(q, up) + 0.015) * scale.y, 0.5 - depth * 0.55, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
in vec3 p, n, info;
in float shadeDistance;
uniform float extent, snowLine, sunAngle;
uniform bool waterOn;
out vec4 color;
float hash(vec2 t) { return fract(sin(dot(t, vec2(27.17, 113.9))) * 43758.5453); }
float noise(vec2 p) {
    vec2 k = floor(p), f = fract(p);
    f *= f * (3.0 - 2.0 * f);
    return mix(mix(hash(k), hash(k + vec2(1,0)), f.x), mix(hash(k+vec2(0,1)), hash(k+1.0), f.x), f.y);
}
void main() {
    vec3 normal = normalize(n);
    float h = p.y * extent, slope = 1.0 - max(0.0, normal.y);
    float terrain = noise(p.xz * 35.0) * 0.62 + noise(p.xz * 180.0) * 0.28 + noise(p.xz * 720.0) * 0.1;
    vec3 green = mix(vec3(0.20,0.25,0.17), vec3(0.46,0.46,0.31), terrain);
    vec3 rock = mix(vec3(0.28,0.31,0.32), vec3(0.61,0.57,0.49), terrain);
    vec3 stone = mix(green, rock, smoothstep(0.04,0.24,slope + terrain * 0.09 + smoothstep(350.0,snowLine,h)*0.07));
    float ice = smoothstep(snowLine-110.0,snowLine+140.0,h + terrain*210.0 - slope*940.0);
    vec3 land = mix(stone, vec3(0.75,0.81,0.83) + vec3(0.15)*terrain, ice);
    vec3 sun = normalize(vec3(cos(sunAngle),0.72,sin(sunAngle)));
    float direct = max(0.0, dot(normal,sun));
    land *= vec3(0.46,0.55,0.66) + vec3(0.72,0.65,0.52) * direct;
    land *= clamp(1.0 + info.y * 1.35, 0.66, 1.07);
    if (waterOn && info.x > 0.00015) {
        float deep = smoothstep(0.0,0.012,info.x);
        land = mix(vec3(0.20,0.46,0.48),vec3(0.07,0.22,0.31),deep) + terrain * 0.045;
    }
    if (info.z > 0.5) land = vec3(0.28,0.76,0.82) * (0.8 + 0.2 * direct);
    float haze = smoothstep(-0.12,0.62,-shadeDistance) * 0.34;
    color = vec4(mix(land,vec3(0.59,0.67,0.69), haze),1.0);
}`;

export function terrainViewport(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false });
    if (!gl) throw new Error('WebGL2 is required for the relief view.');
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const s = gl.createShader(type);
        gl.shaderSource(s, source);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        gl.attachShader(p, s);
        gl.deleteShader(s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    gl.useProgram(p);
    gl.enable(gl.DEPTH_TEST);
    const uniforms = Object.fromEntries(['right', 'up', 'forward', 'scale', 'elevation', 'focus',
        'extent', 'snowLine', 'sunAngle', 'waterOn'].map(name => [name, gl.getUniformLocation(p, name)]));
    const surfaceBuffer = gl.createBuffer(), elementBuffer = gl.createBuffer(), riverBuffer = gl.createBuffer();
    let triangles = 0, riverVertices = 0, extent = 1;
    const bindVertices = buffer => {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        for (let i = 0; i < 3; i++) {
            gl.enableVertexAttribArray(i);
            gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 36, i * 12);
        }
    };

    function setTerrain(layer, size, halo, spacing) {
        const { height, level, river, receiver, discharge } = layer;
        const visible = size - 2 * halo;
        extent = (visible - 1) * spacing;
        const vertices = new Float32Array(visible * visible * 9);
        const indices = new Uint32Array((visible - 1) ** 2 * 6);
        const streams = [];
        const place = (x, y, j, offset = 0) => {
            const h = height[j] + offset;
            return [(x - halo) * spacing / extent - 0.5, h / extent, (y - halo) * spacing / extent - 0.5];
        };
        let nextTriangle = 0;
        for (let y = 0; y < visible; y++) {
            for (let x = 0; x < visible; x++) {
                const i = y * visible + x, gx = x + halo, gy = y + halo, j = gy * size + gx;
                const nx = (height[j - 1] - height[j + 1]) / (2 * spacing);
                const nz = (height[j - size] - height[j + size]) / (2 * spacing);
                const depth = Number.isFinite(level[j]) ? (level[j] - height[j]) / extent : -0.001;
                const curvature = (height[j - 1] + height[j + 1] + height[j - size] + height[j + size] - 4 * height[j]) / (4 * spacing);
                vertices.set([...place(gx, gy, j), nx, 1, nz, depth, curvature, 0], i * 9);
                if (x + 1 < visible && y + 1 < visible) {
                    indices.set([i, i + visible, i + 1, i + 1, i + visible, i + visible + 1], nextTriangle);
                    nextTriangle += 6;
                }
                if (!river[j]) continue;
                const r = receiver[j], rx = r % size, ry = Math.floor(r / size);
                if (rx < halo || ry < halo || rx >= size - halo || ry >= size - halo) continue;
                const a = place(gx, gy, j, 4);
                const b = place(rx, ry, r, 4);
                const width = (1.5 + 2.7 * Math.sqrt(discharge[j])) / extent;
                const len = Math.hypot(rx - gx, ry - gy);
                const dx = (ry - gy) / len * width, dz = (gx - rx) / len * width;
                const point = ([px, py, pz], sign) => [px + dx * sign, py, pz + dz * sign, 0, 1, 0, 0, 0, 1];
                const a0 = point(a, 1), a1 = point(a, -1), b0 = point(b, 1), b1 = point(b, -1);
                streams.push(...a0, ...a1, ...b0, ...a1, ...b1, ...b0);
            }
        }
        triangles = indices.length;
        riverVertices = streams.length / 9;
        gl.bindBuffer(gl.ARRAY_BUFFER, surfaceBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, riverBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(streams), gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elementBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    }

    function render({ yaw, pitch, zoom, focus, snowLine, sun, waterOn }) {
        const ratio = Math.min(2, devicePixelRatio);
        const w = Math.round(canvas.clientWidth * ratio), h = Math.round(canvas.clientHeight * ratio);
        if (!w || !h) return;
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        gl.viewport(0, 0, w, h);
        gl.clearColor(0.59, 0.67, 0.69, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.useProgram(p);
        const c = Math.cos(yaw), s = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
        gl.uniform3f(uniforms.right, c, 0, -s);
        gl.uniform3f(uniforms.up, -s * sp, cp, -c * sp);
        gl.uniform3f(uniforms.forward, s * cp, sp, c * cp);
        gl.uniform2f(uniforms.scale, zoom, zoom * w / h);
        gl.uniform1f(uniforms.elevation, 1.03);
        gl.uniform1f(uniforms.focus, focus / extent);
        gl.uniform1f(uniforms.extent, extent);
        gl.uniform1f(uniforms.snowLine, snowLine);
        gl.uniform1f(uniforms.sunAngle, sun);
        gl.uniform1i(uniforms.waterOn, waterOn);
        bindVertices(surfaceBuffer);
        gl.drawElements(gl.TRIANGLES, triangles, gl.UNSIGNED_INT, 0);
        if (waterOn && riverVertices) {
            bindVertices(riverBuffer);
            gl.drawArrays(gl.TRIANGLES, 0, riverVertices);
        }
    }
    return { setTerrain, render };
}

export function drawMap(canvas, layer, proto, size, halo, mode, waterOn, guide, changeScale = 100) {
    const side = size - 2 * halo;
    canvas.width = side;
    canvas.height = side;
    const context = canvas.getContext('2d');
    const image = context.createImageData(side, side);
    const { height, level, river } = layer;
    for (let y = 0; y < side; y++) {
        for (let x = 0; x < side; x++) {
            const i = (y + halo) * size + x + halo, j = (y * side + x) * 4;
            const dh = height[i] - proto[i];
            const wet = waterOn && (river[i] || Number.isFinite(level[i]));
            const relief = Math.max(0.22, Math.min(0.79, 0.54 + (height[i - 1] - height[i + 1] + height[i - size] - height[i + size]) / 270));
            const e = Math.min(1, Math.abs(dh) / changeScale);
            const tone = mode === 'change'
                ? (dh < 0 ? [46 + e * 207, 49 + e * 81, 49 + e * 23] : [46 + e * 40, 49 + e * 160, 49 + e * 156])
                : [relief * 239, relief * 251, relief * 235];
            const rgb = guide?.[i] ? [228, 159, 66] : wet ? [65, 175, 190] : tone;
            image.data.set([...rgb, 255], j);
        }
    }
    context.putImageData(image, 0, 0);
}
