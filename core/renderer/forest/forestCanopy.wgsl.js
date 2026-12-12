// The forest past its canopy mesh (ForestCanopyLayer.js, to about 48 km), baked on the terrain: the same patches of
// crowns the mesh's coarse levels draw (forestPatchRank: one octave set, finer octaves dropped by footprint, so the mesh
// and this agree where one hands over to the other), lit as the mesh lights its canopy (wrapped sun on leaves, sky
// through the crowns' occlusion, a hotspot with the sun behind the viewer), in the mesh's colours.
// buildForestPatchWGSL is self-contained (its own copy of the lattice's value noise, bit for bit ecoNoise3), so the
// terrain shader can include it without the lattice's names.

import { buildForestStockingWGSL } from '../../world/forest/forestField.wgsl.js';
import { SPECIES, SPECIES_BY_ID } from './trees/species.js';

/**
 * Each stand's canopy colour seen from above (linear), from a compiled registry: its species' foliage by their shares,
 * the lighter young shoots that top their crowns included. [{ id, color }] for buildForestPatchWGSL.
 */
export function forestStandColors(compiled) {
    const out = [];
    for (const stand of compiled?.stands ?? []) {
        let total = 0;
        const sum = [0, 0, 0];
        for (const t of stand.trees ?? []) {
            const s = SPECIES[SPECIES_BY_ID[t.species]];
            if (!s) continue;
            const w = Number.isFinite(t.share) ? Math.max(0, t.share) : 1;
            const tip = s.params.tipColor ?? s.params.leafColor;
            for (let j = 0; j < 3; j++) sum[j] += w * (s.params.leafColor[j] * 0.65 + tip[j] * 0.35);
            total += w;
        }
        if (total > 0 && Number.isInteger(stand.numericId)) out.push({ id: stand.numericId, color: sum.map(x => x / total) });
    }
    return out;
}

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
// Where crowns gather within a stand, 0..1 (a point is canopy where this is under its cover): octaves of 420, 150 and
// 45 m; an octave finer than the footprint (m) is replaced by its mean.
fn forestPatchRank(world: vec3<f32>, footprint: f32) -> f32 {
    let w2 = 1.0 - smoothstep(50.0, 150.0, footprint);
    let w3 = 1.0 - smoothstep(12.0, 40.0, footprint);
    let o1 = fpNoise3(world / 420.0, FP_SEED ^ 0x91u);
    let o2 = mix(0.5, fpNoise3(world / 150.0, FP_SEED ^ 0x93u), w2);
    let o3 = mix(0.5, fpNoise3(world / 45.0, FP_SEED ^ 0x95u), w3);
    return smoothstep(0.24, 0.76, o1 * 0.6 + o2 * 0.28 + o3 * 0.12);
}
${buildForestStockingWGSL({ noise: 'fpNoise3', seed: 'FP_SEED', name: 'fp' })}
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
// spans there; level: the ground normal's cosine to up.
fn forestCanopyOver(ground: vec3<f32>, e: EcologySample, distance: f32, toEye: vec3<f32>, up: vec3<f32>, sunDir: vec3<f32>,
                    sun: vec3<f32>, ambient: vec3<f32>, land: vec2<f32>, world: vec3<f32>, footprint: f32, level: f32) -> vec3<f32> {
    if (e.status == ECO_UNKNOWN || e.cover <= 0.001) { return ground; }
    let fade = smoothstep(${FOREST_CANOPY_NEAR}.0, ${FOREST_CANOPY_FULL}.0, distance);
    if (fade <= 0.0) { return ground; }
    // The mesh's patches, as a share of the pixel (soft over its footprint), off cliffs.
    let rank = forestPatchRank(world, footprint);
    let soft = clamp(footprint / 1500.0, 0.03, 0.25);
    // Where the forest is: its extent (stocking undone); thinner stocking only lightens it (sun on what is between crowns).
    let extent = fpExtent(e.cover, world, footprint);
    let seen = smoothstep(rank - soft, rank + soft, extent * 1.08) * smoothstep(0.72, 0.88, level);
    let cs = dot(sunDir, up);
    let day = smoothstep(-0.1, 0.2, cs);
    // As the mesh: wrapped sun on leaves through the crowns' occlusion (ao ~0.8), the sky through them, a hotspot.
    let ao = 0.8;
    let direct = max((cs + 0.45) / 1.45, 0.0) * mix(0.45, 1.0, ao);
    let hot = exp(-(1.0 - saturate(dot(toEye, sunDir))) * 22.0);
    let skyTint = ambient / max(dot(ambient, vec3<f32>(0.333)), 1.0e-4);
    let sky = (ambient + dot(sun, vec3<f32>(0.333)) * 0.34 * day * mix(vec3<f32>(1.0), skyTint, 0.8)) * land.y * pow(ao, 1.4) * mix(0.6, 1.0, ao);
    // Mottled as the mesh's patches are: brighter crowns at their middles, groves differing (octaves dropped by footprint).
    let wm = 1.0 - smoothstep(60.0, 220.0, footprint);
    let mottle = mix(0.5, fpNoise3(world / 150.0, FP_SEED ^ 0x97u), wm) * 0.6 + fpNoise3(world / 700.0, FP_SEED ^ 0x99u) * 0.4;
    let albedo = forestStandAlbedo(e.stand, mottle) * 0.8 * mix(0.6, 1.0, ao) * mix(0.8, 1.1, saturate(e.cover * 1.08 - rank + 0.5));
    // The mesh's tint for what shows among the crowns (ForestCanopyLayer CANOPY_TINT).
    let thin = saturate(e.cover / max(extent, 1e-3));
    let canopy = albedo * mix(1.12, 1.0, thin) * vec3<f32>(0.79, 0.65, 0.76) * (sun * land.x * direct * (1.0 + 0.4 * hot) + sky);
    return mix(ground, canopy, seen * fade);
}
`;
