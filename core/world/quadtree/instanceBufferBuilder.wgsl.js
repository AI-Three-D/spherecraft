// js/world/quadtree/instanceBufferBuilder.wgsl.js
//
// WGSL compute shader that builds per-frame terrain instance data from the
// visible tile list produced by the quadtree traversal pass.
//
// Responsibilities:
//   - Build a hash table of visible tiles for neighbor LOD lookups
//   - Resolve loaded tile residency (exact or nearest parent)
//   - Emit instance data into a unified storage buffer
//   - Write indirect draw args (one per geometry LOD)
//   - Emit feedback requests for missing tiles

/** Workgroups of the build step. */
export const BUILD_WORKGROUPS = 4;

// Bytes per instance in the edge stitch buffer (two vec4<u32>, see edgeStitchFor).
export const EDGE_STITCH_RECORD_BYTES = 32;

/**
 * Build the WGSL source for the instance buffer builder.
 *
 * @param {object} [config]
 * @param {number}   [config.workgroupSize=64]
 * @param {number}   [config.maxGeomLOD=6]
 * @param {boolean}  [config.edgeStitch=false] also write the per-instance
 *   edge stitch records (binding 9, EDGE_STITCH_RECORD_BYTES each)
 * @returns {string}
 */
export function buildInstanceBuilderShaderSource(config = {}) {
    const WG = config.workgroupSize ?? 64;
    const maxGeomLOD = config.maxGeomLOD ?? 6;
    const lodLevels = maxGeomLOD + 1;
    const edgeStitch = config.edgeStitch === true;

    return /* wgsl */`
// ─── Quadtree Instance Builder ────────────────────────────────────────────

struct TraversalParams {
    cameraPosition : vec3<f32>,
    _pad0          : f32,
    planetOrigin   : vec3<f32>,
    planetRadius   : f32,
    viewProjection : mat4x4<f32>,
    faceSize       : f32,
    maxDepth       : u32,
    screenHeight   : f32,
    tanHalfFov     : f32,
    lodFactor         : f32,
    lodErrorThreshold : f32,
    maxVisibleTiles   : u32,
    queueCapacity     : u32,
    maxGeomLOD         : u32,
    visibleTableMask   : u32,
    visibleTableCapacity : u32,
    loadedTableMask    : u32,
    loadedTableCapacity : u32,
    maxFeedback        : u32,
    useFrustumCulling  : u32,
    useHorizonCulling  : u32,

    maxHeightDisplacement : f32,
    horizonGroundCos : f32,
    horizonBlendScale : f32,
    currentEpoch : u32,
    doVisibleClear : u32,
    _padEnd : f32,
};

struct VisibleEntry {
    key : vec2<u32>,   // low, high
    epoch : atomic<u32>,
    _pad  : u32,
};

struct LoadedEntry {
    keyLo : u32,
    keyHi : u32,
    layer : u32,
    _pad  : u32,
};

struct ChunkInstance {
    position: vec3<f32>,
    face: u32,
    chunkLocation: vec2<f32>,
    chunkSizeUV: f32,
    _pad: f32,
    uvOffset: vec2<f32>,
    uvScale: f32,
    lod: u32,
    neighborLODs: vec2<u32>,
    layer: u32,
    edgeMask: u32,
}

const MAX_LOD_LEVELS : u32 = ${lodLevels}u;
const EMPTY_KEY : u32 = 0xFFFFFFFFu;

struct MetaData {
    lodCounts: array<atomic<u32>, MAX_LOD_LEVELS>,
    lodOffsets: array<u32, MAX_LOD_LEVELS>,
    lodWrite: array<atomic<u32>, MAX_LOD_LEVELS>,
    indirectArgs: array<u32, MAX_LOD_LEVELS * 5u>,
    feedbackCount: atomic<u32>,

    parentFallbackHits: atomic<u32>,
    coveringProbeSum: atomic<u32>,
    coveringProbeCount: atomic<u32>,
    coveringProbeMisses: atomic<u32>,
}

@group(0) @binding(0) var<uniform> params : TraversalParams;
@group(0) @binding(1) var<storage, read> visibleTiles : array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> traversalCounters : array<atomic<u32>, 4>;
@group(0) @binding(3) var<storage, read_write> visibleTable : array<VisibleEntry>;
@group(0) @binding(4) var<storage, read> loadedTable : array<LoadedEntry>;
@group(0) @binding(5) var<storage, read_write> instanceBuffer : array<ChunkInstance>;
@group(0) @binding(6) var<storage, read_write> metaData : MetaData;
@group(0) @binding(7) var<storage, read_write> feedbackBuffer : array<vec4<u32>>;
@group(0) @binding(8) var<storage, read> lodIndexCounts : array<u32>;
${edgeStitch ? `// Two vec4<u32> per instance, same index as instanceBuffer (see edgeStitchFor).
@group(0) @binding(9) var<storage, read_write> edgeStitch : array<vec4<u32>>;
` : ''}
const WORKGROUP_SIZE : u32 = ${WG}u;

fn makeKeyLo(x : u32, y : u32) -> u32 {
    return x | (y << 16u);
}

fn makeKeyHi(face : u32, depth : u32) -> u32 {
    return (depth & 0xFFFFu) | (face << 16u);
}
fn hashKey(keyLo : u32, keyHi : u32, mask : u32) -> u32 {
    let kl = keyLo ^ (keyLo >> 16u);
    let kh = keyHi ^ (keyHi >> 16u);
    let h = (kl * 0x9E3779B1u) ^ (kh * 0x85EBCA77u);
    return h & mask;
}
// All threads insert at once, each its own tiles: a slot of an earlier frame (or empty, epoch 0) is claimed by its epoch.
fn insertVisible(face : u32, depth : u32, x : u32, y : u32) {
    let keyLo = makeKeyLo(x, y);
    let keyHi = makeKeyHi(face, depth);
    var idx = hashKey(keyLo, keyHi, params.visibleTableMask);
    var tries = 0u;
    loop {
        if (tries >= params.visibleTableCapacity) { break; }
        let seen = atomicLoad(&visibleTable[idx].epoch);
        if (seen != params.currentEpoch) {
            let claim = atomicCompareExchangeWeak(&visibleTable[idx].epoch, seen, params.currentEpoch);
            if (claim.exchanged) {
                visibleTable[idx].key = vec2<u32>(keyLo, keyHi);
                return;
            }
            // Not taken by another: the exchange may fail for no reason.
            if (claim.old_value == seen) { continue; }
        }
        idx = (idx + 1u) & params.visibleTableMask;
        tries++;
    }
}

fn visibleExists(face : u32, depth : u32, x : u32, y : u32) -> bool {
    let keyLo = makeKeyLo(x, y);
    let keyHi = makeKeyHi(face, depth);
    var idx = hashKey(keyLo, keyHi, params.visibleTableMask);
    for (var i = 0u; i < params.visibleTableCapacity; i++) {
        let key = visibleTable[idx].key;
        if (key.y == EMPTY_KEY) {
            return false;
        }
        if (key.y == keyHi && key.x == keyLo &&
            atomicLoad(&visibleTable[idx].epoch) == params.currentEpoch) {
            return true;
        }
        // Stale entry — skip but continue probing
        idx = (idx + 1u) & params.visibleTableMask;
    }
    return false;
}

fn lookupLoaded(face : u32, depth : u32, x : u32, y : u32) -> u32 {
    let keyLo = makeKeyLo(x, y);
    let keyHi = makeKeyHi(face, depth);
    var idx = hashKey(keyLo, keyHi, params.loadedTableMask);
    for (var i = 0u; i < params.loadedTableCapacity; i++) {
        let entry = loadedTable[idx];
        if (entry.keyHi == EMPTY_KEY) {
            return EMPTY_KEY;
        }
        if (entry.keyHi == keyHi && entry.keyLo == keyLo) {
            return entry.layer;
        }
        idx = (idx + 1u) & params.loadedTableMask;
    }
    return EMPTY_KEY;
}

fn computeGeomLOD(depth : u32) -> u32 {
    let diff = i32(params.maxDepth) - i32(depth);
    let clamped = clamp(diff, 0, i32(params.maxGeomLOD));
    return u32(clamped);
}

// LoadedEntry._pad carries per-tile flags written by TileStreamer.
// Bit 0: the tile's material (refinement output) has been copied into its
// layer — the layer is complete, not a geometry-only placeholder.
const LOADED_FLAG_MATERIAL_COMPLETE : u32 = 1u;

// (layer, flags) for a resident tile, or (EMPTY_KEY, 0) when not resident.
fn lookupLoadedEntry(face : u32, depth : u32, x : u32, y : u32) -> vec2<u32> {
    let keyLo = makeKeyLo(x, y);
    let keyHi = makeKeyHi(face, depth);
    var idx = hashKey(keyLo, keyHi, params.loadedTableMask);
    for (var i = 0u; i < params.loadedTableCapacity; i++) {
        let entry = loadedTable[idx];
        if (entry.keyHi == EMPTY_KEY) {
            return vec2<u32>(EMPTY_KEY, 0u);
        }
        if (entry.keyHi == keyHi && entry.keyLo == keyLo) {
            return vec2<u32>(entry.layer, entry._pad);
        }
        idx = (idx + 1u) & params.loadedTableMask;
    }
    return vec2<u32>(EMPTY_KEY, 0u);
}

// Geometry and material are resolved separately for each visible tile.
//
// Geometry: the nearest resident layer (own, then ancestors), the finest
// heights available. Neighbour data-LOD lookups for edge stitching use the
// same rule, so stitching always matches the drawn geometry.
//
// Material: the nearest layer whose material is complete (flag set by
// TileStreamer once the refinement copy is submitted). A visible tile never
// switches from finished material to a geometry-only placeholder: until its
// own refinement lands it keeps the refined ancestor's material on top of
// its own geometry. found = 0 when no complete layer exists up the chain.
//
// Both return (layer, owner depth, found); layer = EMPTY_KEY when not found.
fn resolveGeometrySource(face : u32, depth : u32, x : u32, y : u32) -> vec3<u32> {
    var d = depth;
    var tx = x;
    var ty = y;
    loop {
        let entry = lookupLoadedEntry(face, d, tx, ty);
        if (entry.x != EMPTY_KEY) {
            return vec3<u32>(entry.x, d, 1u);
        }
        if (d == 0u) {
            break;
        }
        tx = tx >> 1u;
        ty = ty >> 1u;
        d = d - 1u;
    }
    return vec3<u32>(EMPTY_KEY, depth, 0u);
}

fn resolveMaterialSource(face : u32, depth : u32, x : u32, y : u32) -> vec3<u32> {
    var d = depth;
    var tx = x;
    var ty = y;
    loop {
        let entry = lookupLoadedEntry(face, d, tx, ty);
        if (entry.x != EMPTY_KEY && (entry.y & LOADED_FLAG_MATERIAL_COMPLETE) != 0u) {
            return vec3<u32>(entry.x, d, 1u);
        }
        if (d == 0u) {
            break;
        }
        tx = tx >> 1u;
        ty = ty >> 1u;
        d = d - 1u;
    }
    return vec3<u32>(EMPTY_KEY, depth, 0u);
}

fn findLoadedSourceDepth(face : u32, depth : u32, x : u32, y : u32) -> u32 {
    let source = resolveGeometrySource(face, depth, x, y);
    if (source.x == EMPTY_KEY) {
        return depth;
    }
    return source.y;
}

fn findRenderedDataLOD(face : u32, depth : u32, x : u32, y : u32, coverDepth : u32) -> u32 {
    let shift = depth - coverDepth;
    let coverX = select(x, x >> shift, shift > 0u);
    let coverY = select(y, y >> shift, shift > 0u);
    let dataDepth = findLoadedSourceDepth(face, coverDepth, coverX, coverY);
    return computeGeomLOD(dataDepth);
}

fn packNeighborLODs(left : u32, right : u32, bottom : u32, top : u32) -> vec2<u32> {
    let l = min(left, 15u);
    let r = min(right, 15u);
    let b = min(bottom, 15u);
    let t = min(top, 15u);
    let packed = l | (r << 4u) | (b << 8u) | (t << 12u);
    return vec2<u32>(packed, 0u);
}

fn computeEdgeMask(selfLOD : u32, left : u32, right : u32, bottom : u32, top : u32) -> u32 {
    var mask : u32 = 0u;
    // Bits 1,2,4,8: neighbor is coarser → vertex stitching + fade (fine chunk side)
    if (left > selfLOD) { mask = mask | 8u; }
    if (right > selfLOD) { mask = mask | 2u; }
    if (bottom > selfLOD) { mask = mask | 4u; }
    if (top > selfLOD) { mask = mask | 1u; }
    // Bits 16,32,64,128: neighbor is finer → fade only (coarse chunk side, bilateral seam fix)
    if (left < selfLOD) { mask = mask | 128u; }
    if (right < selfLOD) { mask = mask | 32u; }
    if (bottom < selfLOD) { mask = mask | 64u; }
    if (top < selfLOD) { mask = mask | 16u; }
    return mask;
}

// A thread's own sums; added to the buffer once (all threads adding to the same three words wait for each other).
var<private> probeSum : u32 = 0u;
var<private> probeCount : u32 = 0u;
var<private> probeMisses : u32 = 0u;
fn recordCoveringProbe(packed : u32) {
    probeSum += packed & 0x7FFFu;
    probeCount += 1u;
    probeMisses += packed >> 15u;
}

fn wrapNeighbor(face : u32, depth : u32, x : i32, y : i32) -> vec3<u32> {
    let gs = i32(1u << depth);
    let maxv = gs - 1;
    if (x >= 0 && x < gs && y >= 0 && y < gs) {
        return vec3<u32>(face, u32(x), u32(y));
    }

    var dir : i32 = -1;
    if (x < 0) {
        dir = 0;
    } else if (x >= gs) {
        dir = 1;
    } else if (y < 0) {
        dir = 2;
    } else if (y >= gs) {
        dir = 3;
    }

    let cx = clamp(x, 0, maxv);
    let cy = clamp(y, 0, maxv);
    let maxu = u32(maxv);
    let cux = u32(cx);
    let cuy = u32(cy);

    // The tile across a face's edge, for the cube mapping the tiles are drawn with (getCubePoint: face 0 (1, y, -x),
    // 1 (-1, y, x), 2 (x, 1, -y), 3 (x, -1, y), 4 (x, y, 1), 5 (-x, y, -1)); tileAddress.js holds the same table.
    if (face == 0u) {
        if (dir == 0) { return vec3<u32>(4u, maxu, cuy); }
        if (dir == 1) { return vec3<u32>(5u, 0u, cuy); }
        if (dir == 2) { return vec3<u32>(3u, maxu, maxu - cux); }
        if (dir == 3) { return vec3<u32>(2u, maxu, cux); }
    }
    if (face == 1u) {
        if (dir == 0) { return vec3<u32>(5u, maxu, cuy); }
        if (dir == 1) { return vec3<u32>(4u, 0u, cuy); }
        if (dir == 2) { return vec3<u32>(3u, 0u, cux); }
        if (dir == 3) { return vec3<u32>(2u, 0u, maxu - cux); }
    }
    if (face == 2u) {
        if (dir == 0) { return vec3<u32>(1u, maxu - cuy, maxu); }
        if (dir == 1) { return vec3<u32>(0u, cuy, maxu); }
        if (dir == 2) { return vec3<u32>(4u, cux, maxu); }
        if (dir == 3) { return vec3<u32>(5u, maxu - cux, maxu); }
    }
    if (face == 3u) {
        if (dir == 0) { return vec3<u32>(1u, cuy, 0u); }
        if (dir == 1) { return vec3<u32>(0u, maxu - cuy, 0u); }
        if (dir == 2) { return vec3<u32>(5u, maxu - cux, 0u); }
        if (dir == 3) { return vec3<u32>(4u, cux, 0u); }
    }
    if (face == 4u) {
        if (dir == 0) { return vec3<u32>(1u, maxu, cuy); }
        if (dir == 1) { return vec3<u32>(0u, 0u, cuy); }
        if (dir == 2) { return vec3<u32>(3u, cux, maxu); }
        if (dir == 3) { return vec3<u32>(2u, cux, 0u); }
    }
    if (face == 5u) {
        if (dir == 0) { return vec3<u32>(0u, maxu, cuy); }
        if (dir == 1) { return vec3<u32>(1u, 0u, cuy); }
        if (dir == 2) { return vec3<u32>(3u, maxu - cux, 0u); }
        if (dir == 3) { return vec3<u32>(2u, maxu - cux, maxu); }
    }
    return vec3<u32>(face, u32(clamp(x, 0, maxv)), u32(clamp(y, 0, maxv)));
}

fn findCoveringDepthDiag(face : u32, depth : u32, x : u32, y : u32) -> vec2<u32> {
    var d = depth;
    var tx = x;
    var ty = y;
    var probes : u32 = 0u;
    loop {
        probes = probes + 1u;
        if (visibleExists(face, d, tx, ty)) {
            return vec2<u32>(d, probes);
        }
        if (d == 0u) {
            break;
        }
        tx = tx >> 1u;
        ty = ty >> 1u;
        d = d - 1u;
    }
    // Fell through to root without finding - return depth with high probe count as flag
    return vec2<u32>(depth, probes | 0x8000u);
}

fn findCoveringDepth(face : u32, depth : u32, x : u32, y : u32) -> u32 {
    var d = depth;
    var tx = x;
    var ty = y;
    loop {
        if (visibleExists(face, d, tx, ty)) {
            return d;
        }
        if (d == 0u) {
            break;
        }
        tx = tx >> 1u;
        ty = ty >> 1u;
        d = d - 1u;
    }
    return depth;
}

// ─── Edge stitching (read by terrainChunkVertexShaderBuilder.js) ─────────
// Two tiles sharing an edge must draw the same line there. Each tile's
// heights are its own 128 texels spanning it edge to edge, so a neighbour of
// another depth interpolates the shared edge from a different texel grid:
// the edges differ by up to the amplitude of the detail between texels
// (metres with micro detail), which opens cracks. The finer tile therefore
// draws its edge vertices on the neighbour's drawn edge, sampled from the
// neighbour's own geometry layer the way the neighbour samples it.
//
// Who follows whom on an edge:
//   - neighbour drawn coarser (covering tile above this depth): this tile;
//   - neighbour subdivided (finer, covering lookup misses): the neighbour;
//   - same depth: the tile whose height data is finer follows the other
//     (data from an ancestor while its own layer streams in); equal data
//     depth from different ancestor layers: the higher layer follows.
//
// Per edge (left, right, bottom, top) one u32 in each of two vec4<u32>:
//   [0] bit 31 stitch, bits 0-11 neighbour geometry layer, bits 12-16 levels
//       from this tile up to the neighbour's tile, bits 17-21 levels from the
//       neighbour up to its geometry layer, bits 22-24 neighbour face
//   [1] neighbour tile x | y << 16, at the neighbour's depth
const EDGE_STITCH_FLAG : u32 = 0x80000000u;

fn edgeStitchFor(nb : vec3<u32>, depth : u32, cover : vec2<u32>,
                 dataDepth : u32, layer : u32) -> vec2<u32> {
    if ((cover.y & 0x8000u) != 0u) {
        return vec2<u32>(0u);
    }
    let coverDepth = cover.x;
    let levels = depth - coverDepth;
    let nx = nb.y >> levels;
    let ny = nb.z >> levels;
    let source = resolveGeometrySource(nb.x, coverDepth, nx, ny);
    if (source.z == 0u || source.x > 0xFFFu) {
        return vec2<u32>(0u);
    }
    var follow = levels > 0u;
    if (levels == 0u) {
        follow = source.y < dataDepth
            || (source.y == dataDepth && source.y < depth && source.x < layer);
    }
    if (!follow) {
        return vec2<u32>(0u);
    }
    let dataLevels = coverDepth - source.y;
    let info = EDGE_STITCH_FLAG
        | (source.x & 0xFFFu)
        | (min(levels, 31u) << 12u)
        | (min(dataLevels, 31u) << 17u)
        | ((nb.x & 7u) << 22u);
    return vec2<u32>(info, (nx & 0xFFFFu) | ((ny & 0xFFFFu) << 16u));
}

// Three steps, each waiting for the last: what is there, the instances (several workgroups: each thread has a tile or
// none, and its chains of lookups are the time this takes), their counts.
@compute @workgroup_size(${WG})
fn prepare(@builtin(local_invocation_id) lid : vec3<u32>) {
    let tid = lid.x;

if (tid == 0u) {
    for (var l = 0u; l < MAX_LOD_LEVELS; l++) {
        atomicStore(&metaData.lodCounts[l], 0u);
        atomicStore(&metaData.lodWrite[l], 0u);
    }
    atomicStore(&metaData.feedbackCount, 0u);
    atomicStore(&metaData.parentFallbackHits, 0u);
    atomicStore(&metaData.coveringProbeSum, 0u);
    atomicStore(&metaData.coveringProbeCount, 0u);
    atomicStore(&metaData.coveringProbeMisses, 0u);
}

    workgroupBarrier();
    storageBarrier();

    // Clear visible hash table (only every N frames; epoch handles staleness)
    if (params.doVisibleClear != 0u) {
        for (var i = tid; i < params.visibleTableCapacity; i += WORKGROUP_SIZE) {
            visibleTable[i].key = vec2<u32>(EMPTY_KEY);
            atomicStore(&visibleTable[i].epoch, 0u);
            visibleTable[i]._pad = 0u;
        }
    }

    workgroupBarrier();
    storageBarrier();

    let visibleCountRaw = atomicLoad(&traversalCounters[2]);
    let visibleCount = min(visibleCountRaw, params.maxVisibleTiles);

    // Insert visible tiles into hash table and count per-LOD
    for (var i = tid; i < visibleCount; i += WORKGROUP_SIZE) {
        let tile = visibleTiles[i];
        insertVisible(tile.x, tile.y, tile.z, tile.w);
        atomicAdd(&metaData.lodCounts[computeGeomLOD(tile.y)], 1u);
    }

    workgroupBarrier();
    storageBarrier();

    if (tid == 0u) {
        var offset : u32 = 0u;
        for (var l = 0u; l < MAX_LOD_LEVELS; l++) {
            let rawCount = atomicLoad(&metaData.lodCounts[l]);
            var clampedCount = rawCount;
            if (offset + clampedCount > params.maxVisibleTiles) {
                if (offset < params.maxVisibleTiles) {
                    clampedCount = params.maxVisibleTiles - offset;
                } else {
                    clampedCount = 0u;
                }
            }
            metaData.lodOffsets[l] = offset;
            metaData.indirectArgs[l * 5u] = lodIndexCounts[l];
            metaData.indirectArgs[l * 5u + 1u] = clampedCount;
            metaData.indirectArgs[l * 5u + 2u] = 0u;
            metaData.indirectArgs[l * 5u + 3u] = 0u;
            metaData.indirectArgs[l * 5u + 4u] = offset;
            atomicStore(&metaData.lodWrite[l], 0u);
            offset = offset + clampedCount;
        }
    }

}

@compute @workgroup_size(${WG})
fn build(@builtin(global_invocation_id) id : vec3<u32>) {
    let visibleCount = min(atomicLoad(&traversalCounters[2]), params.maxVisibleTiles);
    for (var i = id.x; i < visibleCount; i += WORKGROUP_SIZE * ${BUILD_WORKGROUPS}u) {
        let tile = visibleTiles[i];
        let face = tile.x;
        let depth = tile.y;
        let x = tile.z;
        let y = tile.w;
        let geomLOD = computeGeomLOD(depth);

        // Neighbor LODs
        let leftCoord = wrapNeighbor(face, depth, i32(x) - 1, i32(y));
        let rightCoord = wrapNeighbor(face, depth, i32(x) + 1, i32(y));
        let bottomCoord = wrapNeighbor(face, depth, i32(x), i32(y) - 1);
        let topCoord = wrapNeighbor(face, depth, i32(x), i32(y) + 1);

        let leftDiag = findCoveringDepthDiag(leftCoord.x, depth, leftCoord.y, leftCoord.z);
        let rightDiag = findCoveringDepthDiag(rightCoord.x, depth, rightCoord.y, rightCoord.z);
        let bottomDiag = findCoveringDepthDiag(bottomCoord.x, depth, bottomCoord.y, bottomCoord.z);
        let topDiag = findCoveringDepthDiag(topCoord.x, depth, topCoord.y, topCoord.z);

        recordCoveringProbe(leftDiag.y);
        recordCoveringProbe(rightDiag.y);
        recordCoveringProbe(bottomDiag.y);
        recordCoveringProbe(topDiag.y);

        let leftDepth = leftDiag.x;
        let rightDepth = rightDiag.x;
        let bottomDepth = bottomDiag.x;
        let topDepth = topDiag.x;

        let leftLOD = findRenderedDataLOD(leftCoord.x, depth, leftCoord.y, leftCoord.z, leftDepth);
        let rightLOD = findRenderedDataLOD(rightCoord.x, depth, rightCoord.y, rightCoord.z, rightDepth);
        let bottomLOD = findRenderedDataLOD(bottomCoord.x, depth, bottomCoord.y, bottomCoord.z, bottomDepth);
        let topLOD = findRenderedDataLOD(topCoord.x, depth, topCoord.y, topCoord.z, topDepth);

        var neighborPacked = packNeighborLODs(leftLOD, rightLOD, bottomLOD, topLOD);
        let edgeMask = computeEdgeMask(geomLOD, leftLOD, rightLOD, bottomLOD, topLOD);

        // Which neighbours are DRAWN by a coarser geometry LOD (their covering
        // leaf depth), as opposed to leftLOD..topLOD above, which follow the
        // depth of the data layer a neighbour currently samples (so a
        // not-yet-loaded neighbour reads as coarser). The terrain shaders'
        // in-tile blend into the next material tier needs what the neighbour
        // actually renders. Same bit layout as edgeMask's coarser bits:
        // left=8, right=2, bottom=4, top=1. Stored in the otherwise-unused
        // neighborLODs.y; the covering lookup reports a miss as the tile's own
        // depth, which correctly reads as "not coarser".
        var geomCoarserMask : u32 = 0u;
        if (computeGeomLOD(leftDepth) > geomLOD) { geomCoarserMask = geomCoarserMask | 8u; }
        if (computeGeomLOD(rightDepth) > geomLOD) { geomCoarserMask = geomCoarserMask | 2u; }
        if (computeGeomLOD(bottomDepth) > geomLOD) { geomCoarserMask = geomCoarserMask | 4u; }
        if (computeGeomLOD(topDepth) > geomLOD) { geomCoarserMask = geomCoarserMask | 1u; }
        neighborPacked.y = geomCoarserMask;

        // Request this tile if its own layer isn't resident yet (a resident
        // but material-incomplete layer is already on its way: no request).
        if (lookupLoaded(face, depth, x, y) == EMPTY_KEY) {
            let fbIdx = atomicAdd(&metaData.feedbackCount, 1u);
            if (fbIdx < params.maxFeedback) {
                feedbackBuffer[fbIdx] = vec4<u32>(face, depth, x, y);
            }
        }

        // Geometry: nearest resident layer (own or ancestor). For an ancestor
        // k levels up, this tile covers the sub-rectangle at
        // (x mod 2^k, y mod 2^k) / 2^k of the ancestor's UV space. (The
        // previous incremental walk summed the bits in reverse order, so
        // every fallback of 2+ levels sampled the wrong part of the
        // ancestor: wrong heights and wrong material.)
        let geometrySource = resolveGeometrySource(face, depth, x, y);
        let useLayer = geometrySource.x;
        if (useLayer == EMPTY_KEY) {
            continue;
        }
        var uvOffset = vec2<f32>(0.0);
        var uvScale = 1.0;
        if (geometrySource.y < depth) {
            let levelsUp = depth - geometrySource.y;
            let span = 1u << levelsUp;
            uvScale = 1.0 / f32(span);
            uvOffset = vec2<f32>(f32(x & (span - 1u)), f32(y & (span - 1u))) * uvScale;
            atomicAdd(&metaData.parentFallbackHits, 1u);
        }

        // Material: nearest layer with complete material, packed into
        // neighborLODs.y next to the coarser-neighbour mask (bits 0-3):
        //   bit 4      no complete material layer exists for this tile
        //   bits 8-19  material layer (pool layers must stay below 4096)
        //   bits 20-24 levels from this tile up to the material layer
        // The vertex shader rebuilds the material UV transform from the tile
        // coordinates and those levels. Detail-tier shaders draw the flat
        // solid-tier color when bit 4 is set (it needs only the tile ids
        // every resident layer has) instead of placeholder material.
        let materialSource = resolveMaterialSource(face, depth, x, y);
        if (materialSource.z == 0u || materialSource.x >= 4096u) {
            neighborPacked.y = neighborPacked.y | 16u;
        } else {
            let materialLevels = min(depth - materialSource.y, 31u);
            neighborPacked.y = neighborPacked.y
                | ((materialSource.x & 0xFFFu) << 8u)
                | (materialLevels << 20u);
        }

        let maxCount = metaData.indirectArgs[geomLOD * 5u + 1u];
        let localIndex = atomicAdd(&metaData.lodWrite[geomLOD], 1u);
        if (localIndex >= maxCount) {
            continue;
        }

        let instanceIndex = metaData.lodOffsets[geomLOD] + localIndex;
        if (instanceIndex >= params.maxVisibleTiles) {
            continue;
        }

        let gridSize = f32(1u << depth);
        let tileWorldSize = params.faceSize / gridSize;
        let chunkOffset = vec3<f32>(f32(x) * tileWorldSize, 0.0, f32(y) * tileWorldSize);
        let chunkLocation = vec2<f32>(f32(x) / gridSize, f32(y) / gridSize);
        let chunkSizeUV = 1.0 / gridSize;

        instanceBuffer[instanceIndex] = ChunkInstance(
            chunkOffset,
            face,
            chunkLocation,
            chunkSizeUV,
            0.0,
            uvOffset,
            uvScale,
            geomLOD,
            neighborPacked,
            useLayer,
            edgeMask
        );
${edgeStitch ? `
        let dataDepth = geometrySource.y;
        let stitchL = edgeStitchFor(leftCoord, depth, leftDiag, dataDepth, useLayer);
        let stitchR = edgeStitchFor(rightCoord, depth, rightDiag, dataDepth, useLayer);
        let stitchB = edgeStitchFor(bottomCoord, depth, bottomDiag, dataDepth, useLayer);
        let stitchT = edgeStitchFor(topCoord, depth, topDiag, dataDepth, useLayer);
        edgeStitch[instanceIndex * 2u] = vec4<u32>(stitchL.x, stitchR.x, stitchB.x, stitchT.x);
        edgeStitch[instanceIndex * 2u + 1u] = vec4<u32>(stitchL.y, stitchR.y, stitchB.y, stitchT.y);
` : ''}    }

    atomicAdd(&metaData.coveringProbeSum, probeSum);
    atomicAdd(&metaData.coveringProbeCount, probeCount);
    atomicAdd(&metaData.coveringProbeMisses, probeMisses);

}

@compute @workgroup_size(1)
fn finish() {
    // ── Post-build: correct instanceCount to actual written count ─────────
    // The indirectArgs.instanceCount was set to the total visible tile count
    // per LOD, but tiles without loaded data were skipped during the build.
    // Without this correction, the draw call renders stale/uninitialized
    // instance slots.
    for (var l = 0u; l < MAX_LOD_LEVELS; l++) {
        let actualCount = atomicLoad(&metaData.lodWrite[l]);
        metaData.indirectArgs[l * 5u + 1u] = actualCount;
    }
}
`;
}
