// Optional game comparison. All modes share a cube-node atlas with identical border values.
export function planetCutPreviewWgsl(mode = 0) {
    if (!mode) return '';
    const read = mode === 1 ? 'pair.x' : mode === 2 ? 'pair.y' : 'mix(pair.x, pair.y, 0.60)';
    return /* wgsl */`
@group(2) @binding(6) var planetCutAtlas: texture_2d_array<u32>;

fn planetCutTap(p: vec2<i32>, face: i32) -> f32 {
    let pair = vec2<f32>(textureLoad(planetCutAtlas, p, face, 0).xy) / 16.0;
    let cut = ${read};
    return cut / (1.0 + cut / 21.0);
}

fn planetCutCubic(t: f32) -> vec4<f32> {
    let a = 1.0 - t;
    return vec4<f32>(a*a*a, 4.0 - 6.0*t*t + 3.0*t*t*t,
        1.0 + 3.0*t + 3.0*t*t - 3.0*t*t*t, t*t*t) / 6.0;
}

fn planetCutCubicGrad(t: f32) -> vec4<f32> {
    return vec4<f32>(-3.0*(1.0-t)*(1.0-t), -12.0*t + 9.0*t*t,
        3.0 + 6.0*t - 9.0*t*t, 3.0*t*t) / 6.0;
}

fn planetCutApply_d(height: vec4<f32>, dir: vec3<f32>) -> vec4<f32> {
    let waterFloor = uniforms.waterParams.y;
    let maxH = maxTerrainHeightM();
    let shoreDistance = (height.x - waterFloor) * maxH;
    if (shoreDistance <= 38.0) { return height; }
    let face = mtnFacePos(dir);
    let cells = f32(textureDimensions(planetCutAtlas).x - 1u);
    let pixel = (vec2<f32>(face.x, face.y) * 0.5 + 0.5) * cells;
    let node = vec2<i32>(clamp(floor(pixel), vec2<f32>(0.0), vec2<f32>(cells - 1.0)));
    let t = clamp(pixel - vec2<f32>(node), vec2<f32>(0.0), vec2<f32>(1.0));
    let h00 = planetCutTap(node, face.face);
    let h10 = planetCutTap(node + vec2<i32>(1, 0), face.face);
    let h01 = planetCutTap(node + vec2<i32>(0, 1), face.face);
    let h11 = planetCutTap(node + vec2<i32>(1, 1), face.face);
    var profile = vec3<f32>(mix(mix(h00, h10, t.x), mix(h01, h11, t.x), t.y),
        mix(h10 - h00, h11 - h01, t.y), mix(h01 - h00, h11 - h10, t.x));
    // Keep exact shared border values. Within two atlas cells blend into
    // the interior's continuous spline, including the blend's derivative.
    let edge = min(pixel, vec2<f32>(cells) - pixel);
    if (min(edge.x, edge.y) > 1.0) {
        let wx = planetCutCubic(t.x);
        let wy = planetCutCubic(t.y);
        let dx = planetCutCubicGrad(t.x);
        let dy = planetCutCubicGrad(t.y);
        var spline = vec3<f32>(0.0);
        for (var j = 0; j < 4; j++) {
            var row = vec4<f32>(0.0);
            for (var i = 0; i < 4; i++) {
                row[i] = planetCutTap(node + vec2<i32>(i - 1, j - 1), face.face);
            }
            spline += vec3<f32>(dot(row, wx) * wy[j], dot(row, dx) * wy[j], dot(row, wx) * dy[j]);
        }
        let blend = clamp((edge - 1.0) * 0.5, vec2<f32>(0.0), vec2<f32>(1.0));
        let alpha = blend * blend * (3.0 - 2.0 * blend);
        let gradient = 3.0 * blend * (1.0 - blend) * sign(vec2<f32>(cells * 0.5) - pixel);
        let valueDiff = spline.x - profile.x;
        profile = mix(profile, spline, alpha.x * alpha.y);
        profile = vec3<f32>(profile.x, profile.yz + valueDiff * gradient * alpha.yx);
    }
    let normal = mtnCubePoint(face.face, 0.0, 0.0);
    let u = mtnCubePoint(face.face, 1.0, 0.0) - normal;
    let v = mtnCubePoint(face.face, 0.0, 1.0) - normal;
    let w = cells / (2.0 * dot(dir, normal));
    let du = (u - face.x * normal) * w * profile.y;
    let dv = (v - face.y * normal) * w * profile.z;
    let cut = vec4<f32>(profile.x, du + dv) / maxH;
    let guard = dQuintic(dClamp((height - dConst(waterFloor + 38.0 / maxH)) * (maxH / 105.0), 0.0, 1.0));
    return height - dMul(cut, guard);
}
`;
}
