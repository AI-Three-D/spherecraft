// The forest past its canopy mesh (ForestCanopyLayer.js, to about 48 km), baked on the terrain: the trees' statistics as
// the mesh's statistical levels draw them (crowns over their cover's share of the ground, the ground between them), lit
// as the mesh lights its canopy (wrapped sun on leaves scaled by the ground's slope to the sun, sky through the crowns'
// occlusion, a hotspot with the sun behind the viewer), in the mesh's colours.
// buildForestPatchWGSL is self-contained (its own copy of the lattice's value noise, bit for bit ecoNoise3), so the
// terrain shader can include it without the lattice's names.

import { SPECIES, SPECIES_BY_ID } from './trees/species.js';

/**
 * Each stand's canopy colour seen from above (linear), from a compiled registry: its species' (speciesSeenColor) by
 * their shares. [{ id, color }] for buildForestPatchWGSL.
 */
export function forestStandColors(compiled) {
    const out = [];
    for (const stand of compiled?.stands ?? []) {
        let total = 0;
        const sum = [0, 0, 0];
        for (const t of stand.trees ?? []) {
            const key = SPECIES_BY_ID[t.species], s = SPECIES[key];
            if (!s) continue;
            const w = Number.isFinite(t.share) ? Math.max(0, t.share) : 1;
            const seen = speciesSeenColor(key);
            for (let j = 0; j < 3; j++) sum[j] += w * seen[j];
            total += w;
        }
        if (total > 0 && Number.isInteger(stand.numericId)) out.push({ id: stand.numericId, color: sum.map(x => x / total) });
    }
    return out;
}

/**
 * The statistical canopy's crowns (the mesh's coarse levels, the baked canopy) against the crown levels' at the same
 * place: a smooth surface has no crowns of their own to shade one another, so this stands for their shaded flanks and
 * the shade between them (matched with tools/perf/forest/bandMatch.mjs where the crown levels hand over).
 */
/** A species' crowns seen from above (linear): its foliage and the lighter young shoots that top them. */
export function speciesSeenColor(key) {
    const p = SPECIES[key].params, tip = p.tipColor ?? p.leafColor;
    return p.leafColor.map((c, j) => c * 0.65 + tip[j] * 0.35);
}

export const FOREST_STAT_CROWNS = 0.66;
export const FOREST_CANOPY_NEAR = 38000;
export const FOREST_CANOPY_FULL = 48000;

/** standColors: forestStandColors' list (each stand's canopy colour); without it, a dark generic green. */
export function buildForestPatchWGSL(seed = 0, standColors = []) {
    return /* wgsl */`
fn fpPcg(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}
fn fpHash3(x: u32, y: u32, z: u32) -> u32 { return fpPcg(x ^ fpPcg(y ^ fpPcg(z + 0x9e3779b9u))); }
fn fpU01(h: u32) -> f32 { return f32(h >> 8u) * (1.0 / 16777216.0); }
fn fpNoise3(p: vec3<f32>, seed: u32) -> f32 {
    let i = floor(p);
    let f = p - i;
    let w = f * f * (3.0 - 2.0 * f);
    let k = vec3<u32>(vec3<i32>(i) + vec3<i32>(1 << 22));
    let s = seed * 0x9E3779B1u;
    let a = mix(fpU01(fpHash3(k.x ^ s, k.y, k.z)), fpU01(fpHash3((k.x + 1u) ^ s, k.y, k.z)), w.x);
    let b = mix(fpU01(fpHash3(k.x ^ s, k.y + 1u, k.z)), fpU01(fpHash3((k.x + 1u) ^ s, k.y + 1u, k.z)), w.x);
    let c = mix(fpU01(fpHash3(k.x ^ s, k.y, k.z + 1u)), fpU01(fpHash3((k.x + 1u) ^ s, k.y, k.z + 1u)), w.x);
    let e = mix(fpU01(fpHash3(k.x ^ s, k.y + 1u, k.z + 1u)), fpU01(fpHash3((k.x + 1u) ^ s, k.y + 1u, k.z + 1u)), w.x);
    return mix(mix(a, b, w.y), mix(c, e, w.y), w.z);
}
const FP_SEED: u32 = ${seed >>> 0}u;
// The canopy's colour for a stand (the mesh's coarse levels and the baked canopy alike), linear.
fn forestStandColor(stand: u32) -> vec3<f32> {
    switch (stand) {
${standColors.map(({ id, color }) => `        case ${id >>> 0}u: { return vec3<f32>(${color.map(x => x.toFixed(4)).join(', ')}); }`).join('\n')}
        default: { return vec3<f32>(0.04, 0.075, 0.036); }
    }
}
fn forestStandAlbedo(stand: u32, n: f32) -> vec3<f32> {
    let hs = f32((stand * 2654435761u) >> 24u) / 255.0;
    return forestStandColor(stand) * mix(0.92, 1.08, hs) * mix(0.85, 1.15, n);
}
`;
}

/** The baked canopy for the terrain's fragment shader. Needs EcologySample and buildForestPatchWGSL. */
export const FOREST_CANOPY_WGSL = /* wgsl */`
// ground: the lit ground colour; world: the point at sea level (m, from the planet's centre); footprint: metres a pixel
// spans there; groundNormal: the ground's normal.
fn forestCanopyOver(ground: vec3<f32>, e: EcologySample, distance: f32, toEye: vec3<f32>, up: vec3<f32>, sunDir: vec3<f32>,
                    sun: vec3<f32>, ambient: vec3<f32>, land: vec2<f32>, world: vec3<f32>, footprint: f32, groundNormal: vec3<f32>) -> vec3<f32> {
    if (e.status == ECO_UNKNOWN || e.cover <= 0.001) { return ground; }
    let fade = smoothstep(${FOREST_CANOPY_NEAR}.0, ${FOREST_CANOPY_FULL}.0, distance);
    if (fade <= 0.0) { return ground; }
    // As the mesh's statistical levels draw the trees: crowns over their cover's share of the ground (more of it seen
    // at a slant), the ground between them; off cliffs.
    let mu = clamp(dot(toEye, up), 0.05, 1.0);
    let slant = min(sqrt(1.0 - mu * mu) / mu, 8.0);
    let seen = (1.0 - pow(1.0 - min(e.cover, 0.98), 1.0 + 0.9 * slant)) * smoothstep(0.72, 0.88, dot(groundNormal, up));
    let cs = dot(sunDir, up);
    let day = smoothstep(-0.1, 0.2, cs);
    // As the mesh: wrapped sun on leaves through the crowns' occlusion (ao ~0.8), scaled by the ground's slope to the
    // sun (as the ground beside it is lit); the sky through them, a hotspot.
    let ao = 0.8;
    let slopeSun = clamp(max(dot(groundNormal, sunDir), 0.0) / max(cs, 0.1), 0.0, 3.0);
    let direct = max((cs + 0.45) / 1.45, 0.0) * mix(0.45, 1.0, ao) * slopeSun;
    let hot = exp(-(1.0 - saturate(dot(toEye, sunDir))) * 22.0);
    let skyTint = ambient / max(dot(ambient, vec3<f32>(0.333)), 1.0e-4);
    let sky = (ambient + dot(sun, vec3<f32>(0.333)) * 0.34 * day * mix(vec3<f32>(1.0), skyTint, 0.8)) * land.y * pow(ao, 1.4) * mix(0.6, 1.0, ao);
    // Mottled as the mesh's coarse levels are: groves differing (octaves dropped by footprint). 0.87: the mesh's crown
    // relief at its mean; FOREST_STAT_CROWNS: its crowns' own shade.
    let wm = 1.0 - smoothstep(60.0, 220.0, footprint);
    let mottle = mix(0.5, fpNoise3(world / 150.0, FP_SEED ^ 0x97u), wm) * 0.6 + fpNoise3(world / 700.0, FP_SEED ^ 0x99u) * 0.4;
    let albedo = forestStandAlbedo(e.stand, mottle) * 0.8 * mix(0.6, 1.0, ao) * 0.87 * ${FOREST_STAT_CROWNS};
    // The mesh's tint for what shows among the crowns (ForestCanopyLayer CANOPY_TINT).
    let canopy = albedo * vec3<f32>(0.95, 0.92, 0.91) * (sun * land.x * direct * (1.0 + 0.4 * hot) + sky);
    return mix(ground, canopy, seen * fade);
}
`;
