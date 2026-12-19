// The local frame of a patch: how a mesh around one anchor on the planet is
// placed without losing precision.
//
// Mesh vertices are stored relative to the anchor. A float32 planet position
// is good to about 3 cm at this radius, so positions are never formed there:
// the direction's change from the anchor is computed directly (the terms that
// cancel are cancelled on paper) and only then scaled by the radius.

/** Point of the cube's surface at a face UV (terrainChunkVertexShaderBuilder.js, getCubePoint). */
export function cubePoint(face, u, v) {
    const s = u * 2 - 1, t = v * 2 - 1;
    return [[1, t, -s], [-1, t, s], [s, 1, -t], [s, -1, t], [s, t, 1], [-s, t, -1]][face];
}
/** Face UV of a direction, projected onto `face` (the inverse of cubePoint; as the carve lab's). */
export function faceUV(face, p) {
    const [x, y, z] = p;
    const st = [[-z / x, y / x], [z / -x, y / -x], [x / y, -z / y], [x / -y, z / -y], [x / z, y / z], [-x / -z, y / -z]][face];
    return [(st[0] + 1) / 2, (st[1] + 1) / 2];
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * @param {object} o
 * @param {number} o.face
 * @param {number} o.x          anchor, fine units on the face
 * @param {number} o.y
 * @param {number} o.heightM    anchor height above the planet radius
 * @param {number} o.fineGrid   fine units per face
 * @param {number} o.radius     planet radius, metres
 */
export function patchFrame({ face, x, y, heightM, fineGrid, radius }) {
    const c0 = cubePoint(face, x / fineGrid, y / fineGrid);
    const cu = cubePoint(face, 1, 0.5), cv = cubePoint(face, 0.5, 1), cc = cubePoint(face, 0.5, 0.5);
    // Cube-surface steps per fine unit along the face's x and y.
    const eu = cu.map((a, i) => (a - cc[i]) * 2 / fineGrid), ev = cv.map((a, i) => (a - cc[i]) * 2 / fineGrid);
    const len0 = Math.sqrt(dot(c0, c0));
    const dir0 = c0.map(a => a / len0);
    const r0 = radius + heightM;
    return { face, x, y, heightM, fineGrid, radius, c0, eu, ev, len0, dir0, r0, anchor: dir0.map(a => a * r0) };
}

/** Position relative to the anchor: dx, dy in fine units from it, dh metres above it. Mirrors framePosition below. */
export function framePosition(f, dx, dy, dh) {
    const d = f.eu.map((a, i) => a * dx + f.ev[i] * dy);
    const len = Math.sqrt(dot(f.c0.map((a, i) => a + d[i]), f.c0.map((a, i) => a + d[i])));
    const k = -(2 * dot(f.c0, d) + dot(d, d)) / (len * f.len0 * (len + f.len0));
    return d.map((a, i) => (a / len + f.c0[i] * k) * (f.r0 + dh) + f.dir0[i] * dh);
}

/** Float32 uniform data for FRAME_WGSL's PatchFrame (80 bytes). */
export function packFrame(f) {
    return new Float32Array([...f.c0, f.len0, ...f.eu, f.r0, ...f.ev, 0, ...f.dir0, 0, ...f.anchor, 0]);
}

export const FRAME_BYTES = 80;

export const FRAME_WGSL = /* wgsl */`
struct PatchFrame {
    c0: vec3<f32>, len0: f32,       // cube point of the anchor and its length
    eu: vec3<f32>, r0: f32,         // cube step per fine unit along x; anchor's distance from the planet's centre
    ev: vec3<f32>, pad0: f32,
    dir0: vec3<f32>, pad1: f32,
    anchor: vec3<f32>, pad2: f32,   // rounded; for rough use only
}
struct FramePoint {
    position: vec3<f32>,            // relative to the anchor
    up: vec3<f32>,
}
fn framePosition(f: PatchFrame, dxy: vec2<f32>, dh: f32) -> FramePoint {
    let d = f.eu * dxy.x + f.ev * dxy.y;
    let len = length(f.c0 + d);
    let k = -(2.0 * dot(f.c0, d) + dot(d, d)) / (len * f.len0 * (len + f.len0));
    let turn = d / len + f.c0 * k;
    var out: FramePoint;
    out.position = turn * (f.r0 + dh) + f.dir0 * dh;
    out.up = normalize(f.dir0 + turn);
    return out;
}
// A gradient along (x, y, height) as a unit world normal.
fn frameNormal(f: PatchFrame, up: vec3<f32>, g: vec3<f32>) -> vec3<f32> {
    let eu = normalize(f.eu);
    let ev = normalize(f.ev);
    let tu = eu - up * dot(eu, up);
    let tv = ev - up * dot(ev, up);
    let n = g.x * cross(tv, up) + g.y * cross(up, tu) + g.z * cross(tu, tv);
    return normalize(n) * sign(dot(cross(tu, tv), up));
}
`;
