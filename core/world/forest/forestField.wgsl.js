// The one forest field every representation reads (ECOLOGY README: trees are the layer after geology).
// - forestCanopy: the canopy a stand carries at a place (cover, top), from the stand's canopy ranges, the habitat's
//   suitability and planet-fixed stand masks. The ecology writer makes the realized field from it (far forest, orbit,
//   light under the canopy); the placement draws trees at the density that realizes the same cover.
// - forestCandidate: a tree candidate of a lattice cell, camera-independent: near geometry, impostors, the canopy
//   medium and obstacles all evaluate the same trees.
// Needs ECOLOGY_LATTICE_WGSL. All scales in metres, so a bigger planet keeps the same forests.

// standScale: metres across the forest's patches (two octaves); standLow/High: unused (kept for configs); edge, edgeOut:
// how far a stand thins in from its outline and out past it (noise units); detail: small gaps inside stands (metres,
// share of area).
export const FOREST_FIELD_DEFAULTS = Object.freeze({
    standScale: 700, standLow: 0.2, standHigh: 0.42, detailScale: 45, detailStrength: 0.12, edge: 0.05, edgeOut: 0.12,
});

const f = x => (Number.isInteger(x) ? `${x}.0` : `${x}`);

/**
 * Stocking and clearings, shared by the field (ecoNoise3) and by renderers that carry their own copy of the noise
 * (forestCanopy.wgsl.js, fpNoise3): ${name}Stocking (0.5..1 of a stand's full number of trees, by noise whose dominant
 * scale drifts: ~400 m in places, ~110 m in others, under a 1.8 km swell), ${name}Open (clearings, ~1.5 % of the forest,
 * 60-250 m), and ${name}Extent (a stand's cover before stocking thinned it, from a realized cover: where the forest is,
 * for representations that draw extent and density apart). Octaves finer than the footprint fade to their means.
 */
export function buildForestStockingWGSL({ noise = 'ecoNoise3', seed = 'FOREST_SEED', name = 'forest' } = {}) {
    const N = (d, k) => `${noise}(world / ${d}.0, ${seed} ^ ${k}u)`;
    const fade = d => `(1.0 - saturate(footprint / ${d}.0 - 0.5))`;
    return /* wgsl */`
fn ${name}Stocking(world: vec3<f32>, footprint: f32) -> f32 {
    let slow = ${N(5000, '0x201')};
    let na = mix(0.5, ${N(1800, '0x203')}, ${fade(1800)});
    let nb = mix(0.5, ${N(420, '0x205')}, ${fade(420)});
    let nc = mix(0.5, ${N(110, '0x207')}, ${fade(110)});
    return 0.5 + 0.5 * smoothstep(0.3, 0.7, 0.5 * na + 0.5 * mix(nb, nc, slow));
}
fn ${name}Open(world: vec3<f32>, footprint: f32) -> f32 {
    let cl = 0.75 * ${N(200, '0x211')} + 0.25 * ${N(70, '0x213')};
    let thr = 0.73 + 0.12 * ${N(3000, '0x215')};
    return mix(0.016, smoothstep(thr, thr + 0.03, cl), ${fade(200)});
}
fn ${name}Extent(cover: f32, world: vec3<f32>, footprint: f32) -> f32 {
    return 1.0 - pow(1.0 - min(cover, 0.97), 1.0 / ${name}Stocking(world, footprint));
}
`;
}

export function buildForestFieldWGSL({ seed = 0, standScale, standLow, standHigh, detailScale, detailStrength, edge, edgeOut } = {}) {
    const c = { ...FOREST_FIELD_DEFAULTS, ...Object.fromEntries(Object.entries({ standScale, standLow, standHigh, detailScale, detailStrength, edge, edgeOut }).filter(([, v]) => v !== undefined)) };
    return /* wgsl */`
const FOREST_SEED: u32 = ${seed >>> 0}u;
const FOREST_STAND_SCALE: f32 = ${f(c.standScale)};
const FOREST_STAND_LOW: f32 = ${f(c.standLow)};
const FOREST_STAND_HIGH: f32 = ${f(Math.max(c.standHigh, c.standLow + 0.001))};
const FOREST_DETAIL_SCALE: f32 = ${f(c.detailScale)};
const FOREST_DETAIL_STRENGTH: f32 = ${f(c.detailStrength)};
const FOREST_EDGE: f32 = ${f(c.edge)};
const FOREST_EDGE_OUT: f32 = ${f(c.edgeOut)};
${buildForestStockingWGSL()}

// The canopy at ground direction dir (unit): (cover 0..1, top m). canopy: the stand's (cover low, high, top low, high).
// Forest grows in stands, not as savanna: the habitat's suitability decides how much of the land is forest (planet-fixed
// patches with soft edges); inside a stand the cover is the stand's own (closed canopy), with a few small gaps.
// footprint: metres a sample stands for; patterns finer than it fade to their means (coarse tiles, orbit).
fn forestCanopy(dir: vec3<f32>, radius: f32, suitability: f32, canopy: vec4<f32>, footprint: f32) -> vec2<f32> {
    let world = dir * radius;
    let n = ecoNoise3(world / FOREST_STAND_SCALE, FOREST_SEED ^ 31u) * 0.62 + ecoNoise3(world / (FOREST_STAND_SCALE * 0.27), FOREST_SEED ^ 37u) * 0.38;
    // The share above the threshold grows with suitability (noise sums gather about 0.5).
    let threshold = 0.5 + (0.55 - suitability) * 0.7;
    // Closed stands (their cover reaching 0.65 and more) keep a roof: a ragged but defined edge, clearings inside. Open
    // ones (a pine heath) thin out to single trees at their edge and in groves.
    let closed = smoothstep(0.45, 0.65, canopy.y);
    // A ragged outline: finer noise moves the stand's edge by tens of metres (its finest octave dropped at coarse
    // footprints), and the forest thins out over a wide margin toward it, to groups and single trees in the open
    // (FOREST_EDGE_OUT outward, FOREST_EDGE inward, in noise units; the cover falls faster than the mask).
    let ragW = 1.0 - saturate(footprint / 55.0 - 0.5);
    let rag = (ecoNoise3(world / 55.0, FOREST_SEED ^ 41u) - 0.5) * 0.1 * ragW + (ecoNoise3(world / 160.0, FOREST_SEED ^ 43u) - 0.5) * 0.07;
    var stand = smoothstep(threshold - mix(FOREST_EDGE_OUT, FOREST_EDGE, closed), threshold + FOREST_EDGE, n + rag);
    stand = stand * mix(0.35, 1.0, stand);
    stand = mix(stand, saturate(suitability * 1.25 - 0.15) * 0.8, saturate(footprint / (FOREST_STAND_SCALE * 0.27) - 0.4));
    var gaps = 1.0 - FOREST_DETAIL_STRENGTH * (1.0 - smoothstep(0.22, 0.3, ecoNoise3(world / FOREST_DETAIL_SCALE, FOREST_SEED ^ 73u)));
    gaps = mix(gaps, 1.0 - 0.15 * FOREST_DETAIL_STRENGTH, saturate(footprint / FOREST_DETAIL_SCALE - 0.5));
    var coverNoise = ecoNoise3(world / 90.0, FOREST_SEED ^ 83u);
    coverNoise = mix(coverNoise, 0.5, saturate(footprint / 90.0 - 0.5));
    // Groves and glades inside a stand (70-210 m): from under half the stand's cover to a fifth over it, so a forest is
    // not one even canopy; at coarse footprints its mean (0.82).
    let grove = ecoNoise3(world / 75.0, FOREST_SEED ^ 47u) * 0.6 + ecoNoise3(world / 210.0, FOREST_SEED ^ 53u) * 0.4;
    let thinning = mix(mix(0.45, 1.2, smoothstep(0.3, 0.7, grove)), 0.82, saturate(footprint / 75.0 - 0.5));
    // Closed stands: clearings (about a tenth of the stand, tens of metres across), the canopy closed elsewhere.
    let clearings = mix(smoothstep(0.24, 0.32, grove), 0.9, saturate(footprint / 75.0 - 0.5));
    let groves = mix(thinning, clearings, closed);
    var cover = mix(canopy.x, canopy.y, coverNoise) * stand * gaps * groves * step(0.02, suitability);
    // Thinned by stocking (Boolean model: lambda * stocking, so cover' = 1 - (1 - cover)^stocking), opened by clearings.
    cover = (1.0 - pow(1.0 - min(cover, 0.97), forestStocking(world, footprint))) * (1.0 - forestOpen(world, footprint));
    let top = mix(canopy.z, canopy.w, ecoNoise3(world / 110.0, FOREST_SEED ^ 97u));
    return vec2<f32>(saturate(cover), top);
}

struct ForestCandidate { patchCoord: vec2<u32>, fraction: vec2<f32>, id: vec2<u32>, hash: u32 };
// Candidate k of lattice cell \`cell\` (cells of \`spacing\` patches on the patch lattice \`patchLevel\`).
fn forestCandidate(face: u32, cell: vec2<u32>, k: u32, spacing: u32, patchLevel: u32) -> ForestCandidate {
    let cellHash = ecoCellHash(face, cell.x, cell.y, 1u, FOREST_SEED);
    let hash = ecoDraw(cellHash, 8u + k);
    let offset = vec2<f32>(u01(ecoDraw(hash, 0u)), u01(ecoDraw(hash, 1u))) * f32(spacing);
    let level = patchLevel - countTrailingZeros(spacing);
    return ForestCandidate(cell * spacing + vec2<u32>(floor(offset)), fract(offset), ecoId(face, level, cell.x, cell.y, k), hash);
}
// The cell's area on the sphere (m²), from its middle (exact enough, and free of f32 cancellation at metre cells).
fn forestCellArea(cell: vec2<u32>, spacing: u32, patchLevel: u32, radius: f32) -> f32 {
    let patches = f32(1u << patchLevel);
    let st = 2.0 * (vec2<f32>(cell * spacing) + vec2<f32>(f32(spacing) * 0.5)) / patches - 1.0;
    let q = 1.0 + dot(st, st);
    let edge = 2.0 * radius * f32(spacing) / patches;
    return edge * edge / (q * sqrt(q));
}
// Nested subsets for distance bands: band 1 keeps one cell of each 2x2 block, band 2 one of those of each 2x2 block of
// blocks, so every tree drawn far is also one drawn near (no identity change across bands).
fn forestSubsetCell(face: u32, block: vec2<u32>, band: u32) -> vec2<u32> {
    if (band == 0u) { return block; }
    var b = block;
    var pick = vec2<u32>(0u);
    if (band >= 2u) {
        let h2 = ecoCellHash(face, b.x, b.y, 1u, FOREST_SEED ^ 0x51u);
        pick = vec2<u32>(h2 & 1u, (h2 >> 1u) & 1u);
        b = b * 2u + pick;
    }
    let h1 = ecoCellHash(face, b.x, b.y, 1u, FOREST_SEED ^ 0x37u);
    return b * 2u + vec2<u32>(h1 & 1u, (h1 >> 1u) & 1u);
}
fn forestInSubset(face: u32, cell: vec2<u32>, band: u32) -> bool {
    return all(forestSubsetCell(face, cell >> vec2<u32>(band), band) == cell);
}
`;
}
