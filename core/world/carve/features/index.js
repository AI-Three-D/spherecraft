// Feature generators: what gets built inside a hole.
//
// A generator describes one kind of terrain feature. Everything else (the
// hole, the mesh, its LODs, the join to the terrain, the controls) is shared:
// add a module to FEATURES and it appears in the lab.
//
// @typedef {object} FeatureGenerator
// @property {string} id
// @property {string} label
// @property {Array<{title: string, open?: boolean, params: Param[]}>} sections   controls; a Param is
//     { key, label, value, min, max, step?, digits? } | { key, label, value, type: 'toggle' }
//     | { key, label, value, type: 'select', options: [[value, text], ...] }
// @property {(raw: object, ctx: Context) => {values: object, notes: string[], disabled: Set<string>}} resolve
//     Turn control values into a buildable set: clamp sizes to the patch,
//     switch off what the shape does not allow, and say so in `notes`. Context is
//     { latticeMeters, site: { landform: object|null, sizeM } }: landform.js createLandform, and the patch's side.
// @property {(values: object, ctx: {latticeMeters: number}) => {width: number, height: number, mask: Uint8Array}} footprint
//     The cells to cut, on the lattice (like hole.js rasterizeShape).
//
// @property {boolean} [wholePatch]   Covers the patch (less one lattice cell all around) instead of standing at a place.
//
// Generators without `wgsl` leave the hole empty. With it:
//
// @property {string} wgsl     Defines
//     featureSolid(p: FeaturePoint) -> f32      below zero inside rock, above zero in air
//     featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32>   loose ground 0..1, rock tint 0..1,
//         land 0..1 and how much that counts: where it is 0, land is what still is at the original ground
//     with the helpers of noise.wgsl.js, `feature` (the uniforms below),
//     featureTable(i) and originalGround(xy) (the smoothed ground, as FeaturePoint.ground, anywhere on the feature). FeaturePoint (insertMesh.wgsl.js) is in metres from the
//     patch centre. `bed` is the point's place in the rock's layers, metres down from
//     their zero, the same for every feature; rock.js turns it into ledges. `cell` is the mesh's cell size: leave out detail it cannot
//     carry (bandLimit) and thicken parts thinner than about 1.5 cells.
// @property {string[]} uniforms                           f32 fields of `feature`, read from pack().uniforms
// @property {(values: object) => {uniforms: object, table?: Float32Array}} pack
// @property {(values: object, rect?: number[]) => {below: number, above: number}} extent
//     How far the feature reaches below and above the original ground, metres:
//     anywhere, or over a rectangle [x0, y0, x1, y1] (metres from the patch
//     centre). Too small leaves holes, too large wastes time on empty cubes.
// @property {(values: object, rect: number[]) => [number, number]} [layers]
//     Instead of extent, for features that replace the ground rather than change it: the
//     highest and the lowest the surface can be over the rectangle, as depths in the rock's layers.
// @property {(values: object, groundAt: (x: number, y: number) => number, ctx: {anchorM: number, latticeMeters: number}) => object|null} [measure]
//     Once the ground is known (carvedFeature.js prepare): new values read from it (heights in metres above the
//     frame's anchor, at metres from the patch centre; anchorM the anchor's height above the planet's radius), or null. Extent, data and the hole's cells are made again
//     from them (the footprint keeps its size; its mask may shrink).
// @property {(values: object) => object} [views]
//     name -> { label, eye: [x, y, h], target: [x, y, h] }, metres from the patch
//     centre and above the original ground there. Names as in main.js VIEWS; they replace the standard views.
//
// Away from its carving, featureSolid must return p.above unchanged: the
// outer lattice cell of the patch is plain terrain, and the mesher forces it
// along the rim.

import { gorge } from './gorge.js';
import { cliffs } from './cliffs.js';
import { openHole } from './openHole.js';
import { valleyWalls } from './valleyWalls.js';
import { steppedSlopes } from './steppedSlopes.js';
import { bluff } from './bluff.js';
import { arch } from './arch.js';
import { sinkholes } from './sinkholes.js';
import { formation } from './formation.js';
import { knobs } from './knobs.js';
import { falls } from './falls.js';
import { butte } from './butte.js';

export const FEATURES = Object.freeze([gorge, cliffs, valleyWalls, steppedSlopes, bluff, arch, sinkholes, formation, knobs, falls, butte, openHole]);

export function featureById(id) { return FEATURES.find(f => f.id === id) ?? FEATURES[0]; }

export function allParams(generator) { return generator.sections.flatMap(s => s.params); }

/** Default control values, with overrides from `read(key)` (URL parameters), undefined when absent. */
export function defaultParams(generator, read) { return readParams(allParams(generator), read); }

export function readParams(list, read = () => undefined) {
    return Object.fromEntries(list.map((p) => {
        const given = read(p.key);
        if (given === undefined || given === null || given === '') return [p.key, p.value];
        if (p.type === 'toggle') return [p.key, given !== '0' && given !== 'false'];
        if (p.type === 'select') {
            const option = p.options.find(([v, text]) => String(v) === given || text === given);
            return [p.key, option ? option[0] : p.value];
        }
        const n = Number(given);
        return [p.key, Number.isFinite(n) ? Math.min(p.max, Math.max(p.min, n)) : p.value];
    }));
}
