// Optional game comparison. All modes share a cube-node atlas with identical border values.
// Modes 1-3 cut the game's terrain by a valley-depth atlas; mode 4 replaces the
// terrain with the erosion oracle's (tools/erosion-oracle/game/exportAtlas.mjs).
import { ORACLE_ATLAS_OFFSET_M, ORACLE_ATLAS_SCALE } from './planetCutPreview.js';
import { oracleDetailWgsl } from './oracleDetail.wgsl.js';
import { groundReliefWgsl } from './groundRelief.js';
import { WET_PLACE } from './oracleWetness.js';

const f = x => (Number.isInteger(x) ? `${x}.0` : String(x));

// fn ${name}(dir) -> vec4(value, d value / d dir) of the atlas channel ${tap}. Each cube face draws a cubic
// B-spline of its own nodes (its grid extended past its edges: the taps there are read bilinearly from the face
// that holds them); within PLANET_EDGE_BLEND nodes of a face's edge the splines of the faces there are averaged,
// weighted by how far inside each face the point lies. The weights are a function of the direction alone, so
// every face draws the same ground along an edge they share, value and slope. Mirrored in JS by
// tools/erosion-oracle/game/levelGrid.mjs planetTaps, which the export's water uses as the drawn ground.
function atlasSampler(name, tap) {
    return /* wgsl */`
fn ${name}Bilinear(dir: vec3<f32>, cells: f32) -> f32 {
    let fp = mtnFacePos(dir);
    let pixel = clamp((vec2<f32>(fp.x, fp.y) * 0.5 + 0.5) * cells, vec2<f32>(0.0), vec2<f32>(cells));
    let base = min(floor(pixel), vec2<f32>(cells - 1.0));
    let node = vec2<i32>(base);
    let t = pixel - base;
    let h00 = ${tap}(node, fp.face);
    let h10 = ${tap}(node + vec2<i32>(1, 0), fp.face);
    let h01 = ${tap}(node + vec2<i32>(0, 1), fp.face);
    let h11 = ${tap}(node + vec2<i32>(1, 1), fp.face);
    return mix(mix(h00, h10, t.x), mix(h01, h11, t.x), t.y);
}

fn ${name}Node(p: vec2<i32>, face: i32, cells: f32) -> f32 {
    let last = i32(cells);
    if (all(p >= vec2<i32>(0)) && all(p <= vec2<i32>(last))) {
        return ${tap}(p, face);
    }
    let q = vec2<f32>(p) / cells * 2.0 - 1.0;
    return ${name}Bilinear(normalize(mtnCubePoint(face, q.x, q.y)), cells);
}

// The B-spline of a face's nodes at pixel (its grid, extended): value, d/dpixel.x, d/dpixel.y.
fn ${name}Spline(face: i32, pixel: vec2<f32>, cells: f32) -> vec3<f32> {
    let base = floor(pixel);
    let node = vec2<i32>(base);
    let t = pixel - base;
    let wx = planetCutCubic(t.x);
    let wy = planetCutCubic(t.y);
    let dx = planetCutCubicGrad(t.x);
    let dy = planetCutCubicGrad(t.y);
    var spline = vec3<f32>(0.0);
    for (var j = 0; j < 4; j++) {
        var row = vec4<f32>(0.0);
        for (var i = 0; i < 4; i++) {
            row[i] = ${name}Node(node + vec2<i32>(i - 1, j - 1), face, cells);
        }
        spline += vec3<f32>(dot(row, wx) * wy[j], dot(row, dx) * wy[j], dot(row, wx) * dy[j]);
    }
    return spline;
}

fn ${name}(dir: vec3<f32>) -> vec4<f32> {
    let cells = f32(textureDimensions(planetCutAtlas).x - 1u);
    let own = mtnFacePos(dir);
    let p = (vec2<f32>(own.x, own.y) * 0.5 + 0.5) * cells;
    var faces = vec3<i32>(own.face, -1, -1);
    if (min(p.x, cells - p.x) < PLANET_EDGE_BLEND) {
        faces.y = mtnFacePos(mtnCubePoint(own.face, select(-2.0, 2.0, own.x > 0.0), 0.0)).face;
    }
    if (min(p.y, cells - p.y) < PLANET_EDGE_BLEND) {
        faces.z = mtnFacePos(mtnCubePoint(own.face, 0.0, select(-2.0, 2.0, own.y > 0.0))).face;
    }
    var sumR = 0.0;
    var gradR = vec3<f32>(0.0);
    var sumH = 0.0;
    var gradH = vec3<f32>(0.0);
    for (var k = 0; k < 3; k++) {
        let face = faces[k];
        if (face < 0) { continue; }
        let n = mtnCubePoint(face, 0.0, 0.0);
        let u = mtnCubePoint(face, 1.0, 0.0) - n;
        let v = mtnCubePoint(face, 0.0, 1.0) - n;
        let dn = dot(dir, n);
        let xy = vec2<f32>(dot(dir, u), dot(dir, v)) / dn;
        let pixel = (xy * 0.5 + 0.5) * cells;
        let w = cells / (2.0 * dn);
        let gx = (u - xy.x * n) * w;
        let gy = (v - xy.y * n) * w;
        // how far inside this face (nodes, negative outside) and its gradient
        var sd = pixel.x;
        var gsd = gx;
        if (cells - pixel.x < sd) { sd = cells - pixel.x; gsd = -gx; }
        if (pixel.y < sd) { sd = pixel.y; gsd = gy; }
        if (cells - pixel.y < sd) { sd = cells - pixel.y; gsd = -gy; }
        let z = (sd + PLANET_EDGE_BLEND) / (2.0 * PLANET_EDGE_BLEND);
        if (z <= 0.0) { continue; }
        let zc = min(z, 1.0);
        let r = zc * zc * (3.0 - 2.0 * zc);
        let dr = gsd * select(6.0 * zc * (1.0 - zc) / (2.0 * PLANET_EDGE_BLEND), 0.0, z >= 1.0);
        let s = ${name}Spline(face, pixel, cells);
        sumR += r;
        gradR += dr;
        sumH += r * s.x;
        gradH += dr * s.x + r * (gx * s.y + gy * s.z);
    }
    let h = sumH / sumR;
    return vec4<f32>(h, (gradH - h * gradR) / sumR);
}
`;
}

const shared = /* wgsl */`
@group(2) @binding(6) var planetCutAtlas: texture_2d_array<u32>;

// Nodes from a cube face's edge within which the faces' splines are averaged (atlasSampler).
const PLANET_EDGE_BLEND: f32 = 1.0;

fn planetCutCubic(t: f32) -> vec4<f32> {
    let a = 1.0 - t;
    return vec4<f32>(a*a*a, 4.0 - 6.0*t*t + 3.0*t*t*t,
        1.0 + 3.0*t + 3.0*t*t - 3.0*t*t*t, t*t*t) / 6.0;
}

fn planetCutCubicGrad(t: f32) -> vec4<f32> {
    return vec4<f32>(-3.0*(1.0-t)*(1.0-t), -12.0*t + 9.0*t*t,
        3.0 + 6.0*t - 9.0*t*t, 3.0*t*t) / 6.0;
}
`;

// the wet ground's patches, stretch and depth: oracleWetness.js WET_PLACE (the export's JavaScript places it the same)
const WET_PATCH_KM = WET_PLACE.patchKm, WET_STRETCH = WET_PLACE.stretch, WET_DEPTH = WET_PLACE.depth;

/**
 * fn terrainWetness(dir) -> f32: how far into ground the drainage keeps wet through dir lies, 0..1: 0.5 at the wet
 * ground's edge, 1 deep in it, 0 well out of it; where the terrain has it: the erosion oracle export's wetness.bin.gz
 * (tools/erosion-oracle/game/wetness.mjs; group 2 binding 7). Else -1 (mires then follow flat ground:
 * biomeLandscape.wgsl.js biomeCover).
 * A node holds the share of its ground wet through (bilinear between nodes, as the atlas). The share is placed within
 * the ground, not spread over it: a world-anchored noise ranks the ground, and the share's worth of it, first in the
 * ranking, is wet; the value is how far the share outruns the rank. A node half wet is wet over half its ground, in
 * patches some hundred metres across, whose edges follow the noise, not the nodes' grid (a sharp step of a bilinear
 * share drew straight edges and square corners along it), and whose middles, deepest where the share is high, hold
 * the pools. Every reader takes it from here (through the tile normal texture's blue), so the terrain, the grass and
 * the habitat's pools agree.
 */
export function terrainWetnessWgsl(mode = 0, { wetness = false } = {}) {
    if (mode !== 4 || !wetness) return /* wgsl */`
fn terrainWetness(dir: vec3<f32>) -> f32 { return -1.0; }
`;
    return /* wgsl */`
@group(2) @binding(7) var oracleWetnessMap: texture_2d_array<f32>;
fn terrainWetness(dir: vec3<f32>) -> f32 {
    let face = mtnFacePos(dir);
    let cells = f32(textureDimensions(oracleWetnessMap).x - 1u);
    let pixel = (vec2<f32>(face.x, face.y) * 0.5 + 0.5) * cells;
    let node = vec2<i32>(clamp(floor(pixel), vec2<f32>(0.0), vec2<f32>(cells - 1.0)));
    let t = clamp(pixel - vec2<f32>(node), vec2<f32>(0.0), vec2<f32>(1.0));
    let a = textureLoad(oracleWetnessMap, node, face.face, 0).r;
    let b = textureLoad(oracleWetnessMap, node + vec2<i32>(1, 0), face.face, 0).r;
    let c = textureLoad(oracleWetnessMap, node + vec2<i32>(0, 1), face.face, 0).r;
    let d = textureLoad(oracleWetnessMap, node + vec2<i32>(1, 1), face.face, 0).r;
    let share = mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
    // the ground's rank, about evenly 0..1 (wet first), against the share
    let rank = smoothstep(-0.45, 0.45, fbmAuto_d(dir, ${WET_PATCH_KM.toFixed(2)}, 2, ${WET_PLACE.seed}, 2.0, 0.5).x);
    let lead = share * ${(1 + 2 * WET_STRETCH).toFixed(2)} - ${WET_STRETCH.toFixed(2)} - rank;
    return saturate(0.5 + 0.5 * lead / ${WET_DEPTH.toFixed(2)});
}
`;
}

// erosion: the erosion filter's configuration when the filter is compiled in (mode 4 draws the oracle's meso
// detail with it, oracleDetail.wgsl.js), else null; fields: the export's rock fields format (its oracle.json);
// relief: the export's ground relief parameters (its oracle.json relief, groundRelief.js), null for none.
// stored: the export's stored level below L1 (tools/erosion-oracle/codec: detail.json), null for none.
export function planetCutPreviewWgsl(mode = 0, { lakeTable = null, erosion = null, fields = null, relief = null, stored = null } = {}) {
    if (!mode) return '';
    if (mode === 4) return shared + oracleDetailWgsl({ erosion: stored ? null : erosion, fields }) + groundReliefWgsl({ fields, relief })
        + storedDetailWgsl(stored) + /* wgsl */`
// The oracle's height reads neither the regional macro fields nor the lake table, yet pipelines with automatic
// layouts (the hydrology sampler) bind both whole: these references keep them in those layouts. Never taken.
fn oracleKeepBindings() -> f32 {
    return f32(textureDimensions(regionalMacroA).x + textureDimensions(regionalMacroB).x)${lakeTable === 'read'
        ? ' + lakeRecs[0].x + f32(lakeEntries[0].x)' : ''};
}
// The oracle's ground (m): r = round((m + offset) * scale).
fn oracleTap(p: vec2<i32>, face: i32) -> f32 {
    return f32(textureLoad(planetCutAtlas, p, face, 0).x) / ${f(ORACLE_ATLAS_SCALE)} - ${f(ORACLE_ATLAS_OFFSET_M)};
}
${atlasSampler('oracleSample_d', 'oracleTap')}
// A window's node. Header row 0's second value 2 (exportAtlas.mjs / fine windows): its height carries a fraction
// in the second channel, r + g / 65536 (fine ground needs better than the 0.25 m step); 1: the plain encoding.
fn oracleWindowTap(p: vec2<i32>, layer: i32, last: vec2<i32>) -> f32 {
    let t = textureLoad(planetCutAtlas, clamp(p, vec2<i32>(0), last), layer, 0).xy;
    let fine = textureLoad(planetCutAtlas, vec2<i32>(0, 0), 6, 0).y == 2u;
    let r = f32(t.x) + select(0.0, f32(t.y) / 65536.0, fine);
    return r / ${f(ORACLE_ATLAS_SCALE)} - ${f(ORACLE_ATLAS_OFFSET_M)};
}

// A site window (exportAtlas.mjs: layer 6 holds the table): its ground (m) and its weight, both with their
// gradients, at window node coordinates. Cubic B-spline of the nodes; the weight rises over the outer
// three quarters of the halo, where the window's solution was held to its parent's.
struct OracleWindow { h: vec4<f32>, w: vec4<f32>, }
fn oracleWindow_d(dir: vec3<f32>, k: i32) -> OracleWindow {
    var out = OracleWindow(vec4<f32>(0.0), vec4<f32>(0.0));
    let a = textureLoad(planetCutAtlas, vec2<i32>(0, k + 1), 6, 0).xy;
    let b = vec2<f32>(textureLoad(planetCutAtlas, vec2<i32>(1, k + 1), 6, 0).xy) - 32768.0;
    let size = vec2<f32>(textureLoad(planetCutAtlas, vec2<i32>(2, k + 1), 6, 0).xy);
    let e = textureLoad(planetCutAtlas, vec2<i32>(3, k + 1), 6, 0).xy;
    let face = i32(a.x);
    let N = f32(1u << a.y);
    let normal = mtnCubePoint(face, 0.0, 0.0);
    let dn = dot(dir, normal);
    if (dn <= 0.5) { return out; }
    let u = mtnCubePoint(face, 1.0, 0.0) - normal;
    let v = mtnCubePoint(face, 0.0, 1.0) - normal;
    let f = vec2<f32>(dot(dir, u), dot(dir, v)) / dn;
    let pixel = (f * 0.5 + 0.5) * N - b;
    let halo = f32(e.x);
    let edge = min(pixel, size - pixel);
    let d = min(edge.x, edge.y);
    let start = 0.25 * halo;
    if (d <= start) { return out; }
    // d (pixel) / d dir along each window axis
    let gx = (u - f.x * normal) * (0.5 * N / dn);
    let gy = (v - f.y * normal) * (0.5 * N / dn);
    let edgeGrad = select(select(-gy, gy, pixel.y < size.y - pixel.y), select(-gx, gx, pixel.x < size.x - pixel.x),
        edge.x < edge.y);
    let t = clamp((d - start) / (halo - start), 0.0, 1.0);
    out.w = vec4<f32>(t * t * (3.0 - 2.0 * t), edgeGrad * (6.0 * t * (1.0 - t) / (halo - start)));
    let layer = i32(e.y);
    let last = vec2<i32>(size);
    let node = vec2<i32>(floor(pixel));
    let s = pixel - vec2<f32>(node);
    let wx = planetCutCubic(s.x);
    let wy = planetCutCubic(s.y);
    let dx = planetCutCubicGrad(s.x);
    let dy = planetCutCubicGrad(s.y);
    var spline = vec3<f32>(0.0);
    for (var j = 0; j < 4; j++) {
        var row = vec4<f32>(0.0);
        for (var i = 0; i < 4; i++) {
            row[i] = oracleWindowTap(node + vec2<i32>(i - 1, j - 1), layer, last);
        }
        spline += vec3<f32>(dot(row, wx) * wy[j], dot(row, dx) * wy[j], dot(row, wx) * dy[j]);
    }
    out.h = vec4<f32>(spline.x, gx * spline.y + gy * spline.z);
    return out;
}

// The oracle's terrain in the game's height units, with its gradient: the planet level with its meso detail and
// the low relief of its gentle ground (groundRelief.js: the export's water was computed with it), then the site windows in the order stored (coarse first), each blended in over its halo (a window holds its
// own finer valleys: the detail fades under it).
fn oracleHeight_d(dir: vec3<f32>) -> vec4<f32> {
    var h = oracleSample_d(dir);
    if (h.x < -1.0e30) { h.x += oracleKeepBindings(); }
    let base = h;
    ${stored ? `// the stored level's ground below L1 (it holds the valleys the meso gullies stood in for), faded in by the tile's
    // texel size (storedDetailWeight): coarse tiles are the same whatever pages are resident
    h += storedDetail_d(dir).h * storedDetailWeight();` : 'h = oracleDetail_d(h, dir);'}
    h += groundRelief_d(dir, base);
    let windows = select(0, i32(textureLoad(planetCutAtlas, vec2<i32>(0, 0), 6, 0).x),
        textureNumLayers(planetCutAtlas) > 6u);
    for (var k = 0; k < windows; k++) {
        let w = oracleWindow_d(dir, k);
        if (w.w.x > 0.0) { h = dMix(h, w.h, w.w); }
    }
    return h / maxTerrainHeightM();
}
`;
    const read = mode === 1 ? 'pair.x' : mode === 2 ? 'pair.y' : 'mix(pair.x, pair.y, 0.60)';
    return shared + /* wgsl */`
fn planetCutTap(p: vec2<i32>, face: i32) -> f32 {
    let pair = vec2<f32>(textureLoad(planetCutAtlas, p, face, 0).xy) / 16.0;
    let cut = ${read};
    return cut / (1.0 + cut / 21.0);
}
${atlasSampler('planetCutSample_d', 'planetCutTap')}
fn planetCutApply_d(height: vec4<f32>, dir: vec3<f32>) -> vec4<f32> {
    let waterFloor = uniforms.waterParams.y;
    let maxH = maxTerrainHeightM();
    let shoreDistance = (height.x - waterFloor) * maxH;
    if (shoreDistance <= 38.0) { return height; }
    let cut = planetCutSample_d(dir) / maxH;
    let guard = dQuintic(dClamp((height - dConst(waterFloor + 38.0 / maxH)) * (maxH / 105.0), 0.0, 1.0));
    return height - dMul(cut, guard);
}
`;
}

/**
 * The stored level below L1 (tools/erosion-oracle/codec, an export's detail.json / detail.bin.gz): the oracle's finer
 * level's ground less L1's (metres) at the cells of the face grid N (L2: 4096, 50 m), in pages of P x P cells with an
 * apron of 2 cells a side, packed in a page atlas (group 2 binding 8, r32float); the page table (binding 9, r32uint,
 * a layer per face) holds a page's slot + 1, 0 where none is resident (storedDetailCache.js streams them). Interpolating cubic (Catmull-Rom) through the
 * cells' centres, so the drawn ground passes through the stored level's heights.
 * fn storedDetail_d(dir) -> StoredDetail { h: value and d/d dir in metres, ok: a page was there }.
 */
export function storedDetailWgsl(stored = null) {
    if (!stored) return '';
    const { N, P, apron = 2, perRow, weightTexelM = [12.6, 50.3], faceM } = stored;
    const S = P + 2 * apron;
    return /* wgsl */`
@group(2) @binding(8) var storedDetailAtlas: texture_2d<f32>;
@group(2) @binding(9) var storedDetailTable: texture_2d_array<u32>;
struct StoredDetail { h: vec4<f32>, ok: bool, }
// How much of the stored detail a tile draws: all from texels of ${weightTexelM[0]} m, none from ${weightTexelM[1]} m (the
// hydrology sampler's grid is fine: all of it). storedDetailCache.js STORED_DETAIL_WEIGHT_TEXEL_M.
fn storedDetailWeight() -> f32 {
    let texelM = ${faceM.toFixed(3)} / (f32(max(uniforms.chunkGridSize, 1)) * f32(max(uniforms.chunkSize, 1)));
    return clamp((${weightTexelM[1].toFixed(3)} - texelM) / ${(weightTexelM[1] - weightTexelM[0]).toFixed(3)}, 0.0, 1.0);
}
fn storedCatmull(t: f32) -> vec4<f32> {
    let t2 = t * t; let t3 = t2 * t;
    return vec4<f32>(-0.5 * t3 + t2 - 0.5 * t, 1.5 * t3 - 2.5 * t2 + 1.0, -1.5 * t3 + 2.0 * t2 + 0.5 * t, 0.5 * t3 - 0.5 * t2);
}
fn storedCatmullGrad(t: f32) -> vec4<f32> {
    let t2 = t * t;
    return vec4<f32>(-1.5 * t2 + 2.0 * t - 0.5, 4.5 * t2 - 5.0 * t, -4.5 * t2 + 4.0 * t + 0.5, 1.5 * t2 - t);
}
fn storedDetail_d(dir: vec3<f32>) -> StoredDetail {
    var out = StoredDetail(vec4<f32>(0.0), false);
    let own = mtnFacePos(dir);
    let n = mtnCubePoint(own.face, 0.0, 0.0);
    let u = mtnCubePoint(own.face, 1.0, 0.0) - n;
    let v = mtnCubePoint(own.face, 0.0, 1.0) - n;
    let dn = dot(dir, n);
    let f = vec2<f32>(dot(dir, u), dot(dir, v)) / dn;
    // cell centres at integers
    let p = (f * 0.5 + 0.5) * ${N}.0 - 0.5;
    let cell = floor(p);
    // the page whose cells and apron hold the whole 4 x 4 stencil (cell - 1 .. cell + 2); the same page on both sides
    // of a page's edge, where p falls a rounding below or above an integer
    let page = vec2<i32>(floor((cell + 1.0) / ${P}.0));
    if (any(page < vec2<i32>(0)) || any(page >= vec2<i32>(${N / P}))) { return out; }
    let slot = i32(textureLoad(storedDetailTable, page, own.face, 0).x) - 1;
    if (slot < 0) { return out; }
    let origin = vec2<i32>(slot % ${perRow}, slot / ${perRow}) * ${S} + vec2<i32>(${apron}) - page * ${P};
    let c = vec2<i32>(cell);
    let s = p - cell;
    let wx = storedCatmull(s.x); let wy = storedCatmull(s.y);
    let dx = storedCatmullGrad(s.x); let dy = storedCatmullGrad(s.y);
    var acc = vec3<f32>(0.0);
    for (var j = 0; j < 4; j++) {
        var row = vec4<f32>(0.0);
        for (var i = 0; i < 4; i++) { row[i] = textureLoad(storedDetailAtlas, origin + c + vec2<i32>(i - 1, j - 1), 0).x; }
        acc += vec3<f32>(dot(row, wx) * wy[j], dot(row, dx) * wy[j], dot(row, wx) * dy[j]);
    }
    let w = ${N}.0 / (2.0 * dn);
    let gx = (u - f.x * n) * w;
    let gy = (v - f.y * n) * w;
    out.h = vec4<f32>(acc.x, gx * acc.y + gy * acc.z);   // metres (oracleHeight_d scales at its end)
    out.ok = true;
    return out;
}
`;
}
