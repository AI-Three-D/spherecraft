// Grass (GrassPass.js). One field of tufts, defined on a lattice fixed to each face of the cube the planet is made of, so
// a tuft stays where it grew as the camera moves. Each frame a compute pass walks the patches about the camera, keeps
// the lattice points where the ground the terrain draws is grass (the same landscape rules as terrainPass.wgsl.js), and
// writes each tuft's blades, seed stems and flowers; the draw builds each as a curved strip.
//
// After Ghost of Tsushima (Wohllaib, GDC 2021: Voronoi clumps for height and facing, several blades per instance where
// grass is short, blades turned to the camera when seen edge-on, rounded normals, one scrolling wind field), AMD's mesh
// shader grass (2024: length-kept Bezier, fewer and wider blades far off) and Black Ops 4 (Pesce, 2024: translucency is
// what makes grass, a height ramp is its occlusion, thin highlights, every fake fades near and far).
//
// How many: the ground stays hidden where a sight line's run through the canopy, H d / eye, times blades per m^2 times
// their width is about 2.5. So blades per m^2 fall as 1 / d, and as 1 / H: some 1500 at 2 m in grass 35 cm tall, 300 at
// 10 m, 65 at 46 m with blades widened to a pixel. About 220 thousand blades in view.
//
// Positions are worked out about the camera, never in planet coordinates: those are 131 km long and step by 1.5 cm in
// 32-bit floats, more than a blade is wide. A tuft's place is the face's anchor plus its lattice offset, and the
// difference of two directions on the sphere is computed without subtracting large numbers (placeAbout).

import { GROUND_LAYERS, GROUND_WIDE, GROUND_WIDE_LAYERS } from '../terrain/materials/groundMaterials.js';
import { FLOOR_OPEN_WGSL, floorPoolWGSL, MIRE_POOLS } from '../terrain/materials/floorLayers.js';
import { GRASS_CANOPY, GROUND_LIGHT_WGSL, lattices } from '../terrain/shaders/webgpu/terrainPass.wgsl.js';
import { buildTerrainLightWGSL } from '../terrain/light/terrainLight.wgsl.js';
import { biomeCoverWGSL, unpackBiomeIceWGSL } from '../../../templates/terrain-shaders/biomeLandscape.wgsl.js';
import { GRASS_CANOPY_WGSL, GRASS_HUE_WGSL } from './grassHue.wgsl.js';
import { FIELD_NOISE_WGSL } from './grassField.wgsl.js';
import { GRAIN_LATTICES, GRAIN_SIZE, GRAIN_WRAP_M } from './grassGrain.js';
import { GRASS_PORTRAIT_WGSL, PORTRAIT_PERIOD_M, PORTRAIT_SIZE } from './grassPortraits.js';
import { ECOLOGY_LATTICE_WGSL } from '../../world/ecology/ecologyLattice.wgsl.js';
import { GROUND_LEVELS, buildDrawnGroundWGSL } from '../../world/ecology/drawnGround.wgsl.js';
import { buildWindWGSL } from '../../world/ecology/wind.wgsl.js';
import { buildEcologyReadWGSL } from '../../world/ecology/ecologyField.wgsl.js';
import { buildPropsComputeWGSL } from './groundProps.wgsl.js';
import { GROUND_SINE_WGSL } from '../../world/shaders/webgpu/tileNormalBand.js';
import { buildForestShadowWGSL } from '../forest/forestShadow.wgsl.js';

/** Patches per tile edge (2^6): a patch is 2 m where tiles are 128 m. Lattice points (tufts) per patch edge. */
export const PATCH_LEVELS = GROUND_LEVELS;
export const CELLS = 48;
export const MAX_FACES = 3;
export const GRID_MAX = 256;
/** Strip segments of a blade by distance band, and how many blades each band holds at most. */
export const LOD_SEGMENTS = [7, 4, 2];
/** Blades an instance draws (an index buffer of so many strips). One blade an instance left most of the GPU's vertex
 * lanes empty: the far band alone cost 1.9 ms, 0.8 ms with 16 (M1 Pro, GRASS_FINDINGS.md), and fewer rows a blade cost
 * more, not less. Band starts are multiples of it. */
export const BLADES_PER_INSTANCE = 16;
export const LOD_CAPACITY = [131072, 393216, 524288];
/** A tuft's blade as the cache keeps it (3 x vec4<u32>), and a patch's record of this frame (4 x vec4<u32>). */
export const RECORD_WORDS = 8;
export const PATCH_WORDS = 16;
/** Blades the cache holds, each of its two halves (this frame's, last frame's); entries of each half of its patch table. */
export const STORE_CAP = 1572864;
export const HASH_CAP = 8192;
/** The control words: counts (0 patches, 1-3 blades per band, 4 blades kept, 5 patches to make), then the halves' blade
 * counts (kept from frame to frame), the list of patches to make, and where last frame's patches are now. */
export const CTRL = Object.freeze({ STORE: 4, GEN: 5, COPIED: 6, WHY: 7, SPLIT: 11, PERSIST: 16, GENLIST: 32 });
/** Patches kept in a frame at most: about 15 thousand are in view at 240 m. */
export const MAX_PATCHES = 65536;
/** Tallest blade (m) and widest (m) the packed form holds. */
export const MAX_HEIGHT = 2.0;
export const MAX_WIDTH = 0.4;
/** Widest a tuft's stroke is drawn (m). */
export const TUFT_STROKE_MOST = 0.05;
/**
 * Where a tuft's blades give way to one stroke for the tuft, over frame.dist.w (where a typical blade is thinPixels
 * wide): from 0.6 of it (blades about a pixel wide) to the whole (a stroke about one and a half). TUFT_FILL: the
 * stroke's width over its blades' count times their width (their taper, the share turned to the camera, overlap).
 */
export const STROKE_FROM = 0.6;
export const STROKE_TO = 1.0;
/** A floor plant's stems and twigs are made and drawn to this share of the same distance (grassWgsl.js FLOOR). */
export const STEMS_TO = 0.5;
export const TUFT_FILL = 0.53;
export const FRAME_FLOATS = 100;
export const CONTROL_WORDS = CTRL.GENLIST + 2 * MAX_PATCHES;
export const CTRL_REMAP = CTRL.GENLIST + MAX_PATCHES;
/** Every sway's rate is a whole number of turns in this many seconds, so time can wrap at it without a jump. */
export const WAVE_PERIOD = 3600;
/** Blade kinds. */
export const KIND = Object.freeze({ MEADOW: 0, DRY: 1, WOOD: 2, TUNDRA: 3, REED: 4, SEED: 5, BLOSSOM: 6, SPIKE: 7, LEAF: 8, STEM: 9, BERRY: 10, CARD: 11, PINNA: 12 });
/**
 * The forest floor's plants (core/world/ecology: a stand's ground types under the canopy), as the generator builds them
 * from parts (STEM, LEAF, BERRY): codes of the community table (GrassPass.js floorCommunity).
 */
export const FLOOR = Object.freeze({ BILBERRY: 16, LINGONBERRY: 17, FERN: 18, UNDERSTORY: 19, FOREST_GRASS: 20, BRACKEN: 21, ANEMONE: 22, BRAMBLE: 23, AROID: 24, PALMLET: 25, BLUEBELL: 26, IVY: 27, SEEDLING: 28,
    COTTONGRASS: 29, MARIGOLD: 30, CATTAIL: 31, SAGEBRUSH: 32, CREOSOTE: 33, AGAVE: 34, DESERT_FLOWER: 35, REED: 36, SEDGE: 37, DUNE_GRASS: 38 });
/**
 * A floor plant's leaves go between these sizes in pixels, by their rank, as its cards (KIND.CARD: a strip a stem, painted
 * with its leaves) come in: the same plant, its outline kept, until its cards in turn are under a pixel.
 */
export const LEAF_FULL = 2.0;
export const LEAF_GONE = 1.0;
/** Stands and entries the community table holds (GrassPass.js floorCommunity). */
export const FLOOR_STANDS = 64;
/** Most weight a stand's floor plants grow by in all (their sum's cap): a long list is a richer floor, not a denser one. */
export const FLOOR_MOST = 1.5;
export const FLOOR_ENTRIES = 256;

const n = x => { const s = Number(x).toPrecision(9); return /[.e]/.test(s) ? s : `${s}.0`; };
const v2 = a => `vec2<f32>(${a.map(n).join(', ')})`;
const v3 = a => `vec3<f32>(${a.map(n).join(', ')})`;
const mean = name => v3(GROUND_LAYERS.find(l => l.name === name).mean);


export const FRAME_WGSL = /* wgsl */`
struct Frame {
    clip: mat4x4<f32>,             // of a point about the camera
    planes: array<vec4<f32>, 5>,   // inward, about the camera
    up: vec4<f32>,                 // up at the camera, planet radius
    east: vec4<f32>,               // level directions, height scale (m)
    north: vec4<f32>,              // face size (m)
    sunDir: vec4<f32>,             // time (s, 0..${WAVE_PERIOD}: every sway repeats in that time, so it wraps unseen)
    sunColor: vec4<f32>,           // wind speed (m/s)
    ambient: vec4<f32>,            // radians per pixel
    wind: vec4<f32>,               // wind east, north, gust strength, sway
    dist: vec4<f32>,               // greatest distance, blades per m^2 close by, distance they begin to thin (1 / d), from
                                   // where they are a pixel wide and thin as 1 / d^2 (fewer, wider: the same cover)
    lod: vec4<f32>,                // band edges (m), least width in pixels, most widening
    camera: vec4<f32>,             // from the planet's centre (for the land's light), sea level (m)
    spare0: vec4<u32>,             // (the faces and tables moved to the shared GroundFrame: drawnGround.wgsl.js)
    spare1: vec4<u32>,
    cache: vec4<u32>,              // which half of the cache is this frame's (0 or 1); split; patch cull off; teacher
    light: vec4<f32>,              // the same for every blade pixel this frame (GrassPass.js): the sky's light, the day
    bounce: vec4<f32>,             // the ground's bounce (before the depth in the canopy), the sun's depth factor in it
    thick: vec4<f32>,              // grass blades' width near, far, the distances (m) it grows between (GrassPass.js)
};
`;

const WAVE_WGSL = /* wgsl */`
// A sine at about this rate (rad/s), rounded to a whole number of turns per ${WAVE_PERIOD} s; its phase from the fraction of
// turns, so it stays exact however long the game runs.
fn wave(t: f32, rate: f32, phase: f32) -> f32 {
    let turns = round(rate * ${(WAVE_PERIOD / (2 * Math.PI)).toFixed(6)});
    return sin(6.2831853 * fract((t / ${WAVE_PERIOD}.0) * turns) + phase);
}
`;


// A floor plant built from parts (FLOOR codes, generateMain): a dwarf shrub (bilberry, lingonberry) is a few woody
// stems with small leaves along them and berries where light reaches; a fern is a crown of arching fronds, each a stalk
// with pairs of leaflets along it, longest low on the frond. Leaves are placed on their stem's curve as the vertex
// shader draws it (without wind). Where its leaves fall under a couple of pixels, each stem is one card (KIND.CARD).
// Parts share the plant's rank, so a plant thins out whole; far off its leaves thin out by their own (rule 3).
const FLOOR_TWIG_WGSL = /* wgsl */`
// A stem's curve as vsMain draws a STEM: a quadratic of about its length from its root, leaning toward its facing
// (without wind).
struct Twig { root: vec3<f32>, ctrl: vec3<f32>, tip: vec3<f32>, dir: vec3<f32>, angle: f32, tall: f32 };
fn floorTwig(root: vec3<f32>, up: vec3<f32>, dir: vec3<f32>, angle: f32, tall: f32, lean: f32) -> Twig {
    let tipV = up * (1.0 - 0.55 * lean * lean) + dir * (lean * 1.05);
    let ctrlV = up * 0.68 + dir * (lean * 0.22);
    let size = (2.0 * length(tipV) + length(ctrlV) + length(tipV - ctrlV)) / 3.0;
    return Twig(root, ctrlV * (tall / size), tipV * (tall / size), dir, angle, tall);
}
fn twigAt(t: Twig, s: f32) -> vec3<f32> { return t.root + 2.0 * (1.0 - s) * s * t.ctrl + s * s * t.tip; }
fn twigTangent(t: Twig, s: f32) -> vec3<f32> { return 2.0 * (1.0 - s) * t.ctrl + 2.0 * s * (t.tip - t.ctrl); }
// A bilberry shoot's side twig (tw 1 or 2): from the shoot's upper half, out to one side or the other, near level.
struct SideTwig { twig: Twig, root: vec3<f32>, angle: f32, tall: f32, lean: f32 };
fn floorSideTwig(stem: Twig, hs: u32, tw: u32, up: vec3<f32>, east: vec3<f32>, north: vec3<f32>) -> SideTwig {
    let h = pcg(hs + tw * 0x632BE5ABu);
    let angle = stem.angle + select(-1.0, 1.0, tw == 1u) * mix(0.8, 1.6, u01(h));
    let dir = cos(angle) * east + sin(angle) * north;
    let root = twigAt(stem, mix(0.35, 0.65, u01(pcg(h + 1u))));
    let tall = stem.tall * mix(0.35, 0.55, u01(pcg(h + 2u)));
    let lean = mix(0.55, 0.8, u01(pcg(h + 3u)));
    return SideTwig(floorTwig(root, up, dir, angle, tall, lean), root, angle, tall, lean);
}
// A floor plant's form (FLOOR_PLANT_WGSL): stems (shoots, fronds, leaf stalks) and the leaves on them.
struct FloorForm {
    stems: u32,
    perStem: u32,          // leaves on each stem
    twigs: u32,            // side twigs on each shoot (bilberry)
    lean: vec2<f32>,       // a stem's lean, from..to
    stemWidth: f32,
    leaf: vec2<f32>,       // a leaf's length from..to (m); for paired leaflets, the longest's share of the frond
    leafWidth: f32,        // width over length
    leafLean: vec2<f32>,
    forward: f32,          // how far a leaf points along its stem, against out to its side
    arrange: u32,          // 0 alternate along the stem, 1 in pairs along a frond, 2 a whorl at tFrom
    tFrom: f32,            // where along the stem leaves begin (or the whorl stands)
    profile: f32,          // paired: where along the frond the longest pair stands (0.22 a fern, 0.45 bracken: its foot)
    jitter: f32,           // each leaf's turn at random (rad)
    leafC: vec3<f32>,
    stemC: vec3<f32>,
    fruit: u32,            // 0 none, 1 berries along the stems, 2 berries at their tips, 3 a flower atop each stem
    fruitChance: f32,      // in full light
    fruitSize: f32,
    fruitC: vec3<f32>,
    pinnules: u32,         // lobes along each leaflet (a fern's pinna, KIND.PINNA), 0 for a whole leaf
    fruitKind: u32,        // a flower's kind (fruit 3): a head (KIND.BLOSSOM), a spike of bells (KIND.SPIKE), a seed head
    fruitAlt: vec3<f32>,   // another colour its flowers take on some plants (a desert's bloom)
    fruitAltShare: f32,
};
fn floorForm(code: u32, r: f32) -> FloorForm {
    var f = FloorForm(3u + u32(r * 2.99), 10u, 0u, vec2<f32>(0.15, 0.45), 0.0028, vec2<f32>(0.022, 0.035), 0.58, vec2<f32>(0.55, 0.92), 0.6,
        0u, 0.42, 0.22, 0.7, vec3<f32>(0.085, 0.18, 0.035), vec3<f32>(0.08, 0.16, 0.035), 0u, 0.0, 0.008, vec3<f32>(0.0), 0u, ${KIND.BLOSSOM}u, vec3<f32>(0.0), 0.0);
    switch (code) {
        case ${FLOOR.BILBERRY}u: {
            // Branching shoots of small leaves, blue-black berries along them.
            f.twigs = 2u; f.fruit = 1u; f.fruitChance = 0.4; f.fruitC = vec3<f32>(0.03, 0.035, 0.09);
        }
        case ${FLOOR.LINGONBERRY}u: {
            // Low shoots of small dark glossy leaves, red berries at their tips.
            f.perStem = 9u; f.leaf = vec2<f32>(0.011, 0.017); f.leafWidth = 0.62;
            f.leafC = vec3<f32>(0.04, 0.10, 0.025); f.stemC = vec3<f32>(0.12, 0.075, 0.035);
            f.fruit = 2u; f.fruitChance = 0.55; f.fruitSize = 0.0075; f.fruitC = vec3<f32>(0.40, 0.02, 0.02);
        }
        case ${FLOOR.FERN}u: {
            // A crown of arching fronds, leaflets in pairs, longest a third of the way up.
            f.stems = 5u + u32(r * 3.99); f.perStem = 30u; f.arrange = 1u; f.lean = vec2<f32>(0.5, 0.82); f.stemWidth = 0.0045;
            f.leaf = vec2<f32>(0.24, 0.24); f.leafWidth = 0.3; f.leafLean = vec2<f32>(0.93, 0.93); f.forward = 0.35; f.jitter = 0.2;
            f.leafC = vec3<f32>(0.065, 0.15, 0.03); f.stemC = vec3<f32>(0.09, 0.12, 0.04); f.pinnules = 9u;
        }
        case ${FLOOR.BRACKEN}u: {
            // A few tall fronds held out flat, widest at their foot, yellow-green.
            f.stems = 1u + u32(r * 2.99); f.perStem = 28u; f.arrange = 1u; f.profile = 0.45; f.lean = vec2<f32>(0.45, 0.7);
            f.stemWidth = 0.006; f.leaf = vec2<f32>(0.3, 0.3); f.leafWidth = 0.2; f.leafLean = vec2<f32>(0.85, 0.95); f.forward = 0.3;
            f.jitter = 0.15; f.leafC = vec3<f32>(0.10, 0.19, 0.035); f.stemC = vec3<f32>(0.12, 0.13, 0.05); f.pinnules = 11u;
        }
        case ${FLOOR.ANEMONE}u: {
            // Wood anemone: a slender stem, a whorl of three leaves below a white flower.
            f.stems = 1u + u32(r * 2.99); f.perStem = 3u; f.arrange = 2u; f.tFrom = 0.78; f.lean = vec2<f32>(0.05, 0.25);
            f.stemWidth = 0.0016; f.leaf = vec2<f32>(0.03, 0.05); f.leafWidth = 0.6; f.leafLean = vec2<f32>(0.55, 0.8); f.jitter = 0.3;
            f.leafC = vec3<f32>(0.05, 0.13, 0.03); f.stemC = vec3<f32>(0.10, 0.07, 0.05);
            f.fruit = 3u; f.fruitChance = 0.5; f.fruitSize = 0.017; f.fruitC = vec3<f32>(0.60, 0.58, 0.57);
        }
        case ${FLOOR.BRAMBLE}u: {
            // Arching canes, dark leaves all along them, blackberries where light reaches.
            f.stems = 2u + u32(r * 1.99); f.perStem = 14u; f.tFrom = 0.12; f.lean = vec2<f32>(0.75, 0.95); f.stemWidth = 0.004;
            f.leaf = vec2<f32>(0.04, 0.065); f.leafWidth = 0.62; f.leafLean = vec2<f32>(0.4, 0.8); f.forward = 0.5;
            f.leafC = vec3<f32>(0.035, 0.09, 0.02); f.stemC = vec3<f32>(0.12, 0.05, 0.05);
            f.fruit = 1u; f.fruitChance = 0.35; f.fruitSize = 0.012; f.fruitC = vec3<f32>(0.04, 0.012, 0.03);
        }
        case ${FLOOR.AROID}u: {
            // Large leaves held out on long stalks, dark and glossy.
            f.stems = 3u + u32(r * 3.99); f.perStem = 1u; f.arrange = 2u; f.tFrom = 1.0; f.lean = vec2<f32>(0.35, 0.7); f.stemWidth = 0.006;
            f.leaf = vec2<f32>(0.22, 0.42); f.leafWidth = 0.62; f.leafLean = vec2<f32>(0.55, 0.8); f.forward = 1.0; f.jitter = 0.3;
            f.leafC = vec3<f32>(0.025, 0.085, 0.018); f.stemC = vec3<f32>(0.06, 0.12, 0.03);
        }
        case ${FLOOR.PALMLET}u: {
            // A young palm: arching fronds of long narrow leaflets.
            f.stems = 4u + u32(r * 3.99); f.perStem = 22u; f.arrange = 1u; f.profile = 0.3; f.lean = vec2<f32>(0.45, 0.8); f.stemWidth = 0.005;
            f.leaf = vec2<f32>(0.32, 0.32); f.leafWidth = 0.1; f.leafLean = vec2<f32>(0.8, 0.95); f.forward = 0.45; f.jitter = 0.15;
            f.leafC = vec3<f32>(0.045, 0.11, 0.025); f.stemC = vec3<f32>(0.07, 0.09, 0.03);
        }
        case ${FLOOR.BLUEBELL}u: {
            // Bluebells: strap leaves from the foot, a stalk of nodding blue bells.
            f.stems = 1u; f.perStem = 5u; f.arrange = 2u; f.tFrom = 0.02; f.lean = vec2<f32>(0.05, 0.25); f.stemWidth = 0.003;
            f.leaf = vec2<f32>(0.18, 0.3); f.leafWidth = 0.1; f.leafLean = vec2<f32>(0.55, 0.85); f.forward = 0.0; f.jitter = 0.4;
            f.leafC = vec3<f32>(0.04, 0.11, 0.03); f.stemC = vec3<f32>(0.06, 0.11, 0.04);
            f.fruit = 3u; f.fruitChance = 0.85; f.fruitSize = 0.018; f.fruitC = vec3<f32>(0.12, 0.12, 0.42); f.fruitKind = ${KIND.SPIKE}u;
        }
        case ${FLOOR.IVY}u: {
            // Ivy: low runners over the floor, broad dark glossy leaves along them.
            f.stems = 3u + u32(r * 2.99); f.perStem = 10u; f.tFrom = 0.1; f.lean = vec2<f32>(0.9, 0.98); f.stemWidth = 0.003;
            f.leaf = vec2<f32>(0.03, 0.05); f.leafWidth = 0.9; f.leafLean = vec2<f32>(0.75, 0.95); f.forward = 0.2; f.jitter = 0.9;
            f.leafC = vec3<f32>(0.02, 0.06, 0.015); f.stemC = vec3<f32>(0.08, 0.06, 0.04);
        }
        case ${FLOOR.SEEDLING}u: {
            // A beech or oak seedling: one slender stem, a few broad leaves held out level on its upper half.
            f.stems = 1u; f.perStem = 6u; f.twigs = 2u; f.tFrom = 0.45; f.lean = vec2<f32>(0.05, 0.2); f.stemWidth = 0.004;
            f.leaf = vec2<f32>(0.05, 0.08); f.leafWidth = 0.6; f.leafLean = vec2<f32>(0.5, 0.8); f.forward = 0.3;
            f.leafC = vec3<f32>(0.06, 0.14, 0.03); f.stemC = vec3<f32>(0.12, 0.09, 0.06);
        }
        case ${FLOOR.COTTONGRASS}u: {
            // Cotton grass: slender stalks over a few narrow leaves, each with a white tuft of cotton.
            f.stems = 2u + u32(r * 3.99); f.perStem = 3u; f.tFrom = 0.05; f.lean = vec2<f32>(0.03, 0.2); f.stemWidth = 0.0015;
            f.leaf = vec2<f32>(0.12, 0.22); f.leafWidth = 0.05; f.leafLean = vec2<f32>(0.3, 0.6); f.forward = 0.6;
            f.leafC = vec3<f32>(0.08, 0.11, 0.03); f.stemC = vec3<f32>(0.09, 0.11, 0.04);
            f.fruit = 3u; f.fruitChance = 0.85; f.fruitSize = 0.034; f.fruitC = vec3<f32>(0.78, 0.77, 0.73);
        }
        case ${FLOOR.MARIGOLD}u: {
            // Marsh marigold: round glossy leaves on low stems, bright yellow flowers.
            f.stems = 2u + u32(r * 3.99); f.perStem = 2u; f.tFrom = 0.5; f.lean = vec2<f32>(0.2, 0.5); f.stemWidth = 0.003;
            f.leaf = vec2<f32>(0.04, 0.07); f.leafWidth = 0.95; f.leafLean = vec2<f32>(0.5, 0.8); f.forward = 0.5;
            f.leafC = vec3<f32>(0.04, 0.11, 0.025); f.stemC = vec3<f32>(0.06, 0.10, 0.03);
            f.fruit = 3u; f.fruitChance = 0.8; f.fruitSize = 0.03; f.fruitC = vec3<f32>(0.62, 0.45, 0.02);
        }
        case ${FLOOR.CATTAIL}u: {
            // Cattail: tall strap leaves from the foot, a stalk with its brown head of seed near the top.
            f.stems = 1u; f.perStem = 6u; f.arrange = 2u; f.tFrom = 0.02; f.lean = vec2<f32>(0.02, 0.12); f.stemWidth = 0.006;
            f.leaf = vec2<f32>(0.8, 1.4); f.leafWidth = 0.035; f.leafLean = vec2<f32>(0.12, 0.35); f.forward = 0.0; f.jitter = 0.5;
            f.leafC = vec3<f32>(0.07, 0.13, 0.035); f.stemC = vec3<f32>(0.08, 0.12, 0.04);
            f.fruit = 3u; f.fruitChance = 0.85; f.fruitSize = 0.03; f.fruitC = vec3<f32>(0.10, 0.06, 0.035); f.fruitKind = ${KIND.SEED}u;
        }
        case ${FLOOR.SAGEBRUSH}u: {
            // Sagebrush: a grey-silver shrub, many twiggy shoots of small narrow leaves.
            f.stems = 5u + u32(r * 3.99); f.twigs = 2u; f.perStem = 12u; f.tFrom = 0.35; f.lean = vec2<f32>(0.2, 0.5); f.stemWidth = 0.006;
            f.leaf = vec2<f32>(0.012, 0.022); f.leafWidth = 0.35; f.leafLean = vec2<f32>(0.3, 0.7); f.forward = 0.7; f.jitter = 0.8;
            f.leafC = vec3<f32>(0.15, 0.17, 0.13); f.stemC = vec3<f32>(0.12, 0.10, 0.08);
        }
        case ${FLOOR.CREOSOTE}u: {
            // A creosote bush: open, spreading shoots, small dark olive leaves, tiny yellow flowers.
            f.stems = 4u + u32(r * 3.99); f.twigs = 2u; f.perStem = 10u; f.tFrom = 0.4; f.lean = vec2<f32>(0.3, 0.6); f.stemWidth = 0.007;
            f.leaf = vec2<f32>(0.008, 0.014); f.leafWidth = 0.6; f.leafLean = vec2<f32>(0.4, 0.8); f.forward = 0.5;
            f.leafC = vec3<f32>(0.05, 0.08, 0.025); f.stemC = vec3<f32>(0.10, 0.08, 0.07);
            f.fruit = 1u; f.fruitChance = 0.5; f.fruitSize = 0.008; f.fruitC = vec3<f32>(0.55, 0.45, 0.05);
        }
        case ${FLOOR.AGAVE}u: {
            // An agave: a rosette of thick, pointed blue-grey leaves from the ground.
            f.stems = 1u; f.perStem = 14u; f.arrange = 2u; f.tFrom = 0.02; f.lean = vec2<f32>(0.0, 0.05); f.stemWidth = 0.001;
            f.leaf = vec2<f32>(0.35, 0.7); f.leafWidth = 0.16; f.leafLean = vec2<f32>(0.25, 0.65); f.forward = 0.0; f.jitter = 0.3;
            f.leafC = vec3<f32>(0.10, 0.14, 0.11); f.stemC = vec3<f32>(0.10, 0.14, 0.11);
        }
        case ${FLOOR.DESERT_FLOWER}u: {
            // A desert's annual after rain: a few small leaves, yellow or magenta flowers.
            f.stems = 1u + u32(r * 3.99); f.perStem = 4u; f.tFrom = 0.2; f.lean = vec2<f32>(0.1, 0.4); f.stemWidth = 0.002;
            f.leaf = vec2<f32>(0.015, 0.03); f.leafWidth = 0.4; f.leafLean = vec2<f32>(0.4, 0.8);
            f.leafC = vec3<f32>(0.07, 0.10, 0.04); f.stemC = vec3<f32>(0.08, 0.10, 0.05);
            f.fruit = 3u; f.fruitChance = 0.9; f.fruitSize = 0.02; f.fruitC = vec3<f32>(0.60, 0.42, 0.04);
            f.fruitAlt = vec3<f32>(0.45, 0.08, 0.30); f.fruitAltShare = 0.35;
        }
        default: {}
    }
    return f;
}
// A floor plant's stem st (a shoot, frond, cane or leaf stalk) whose hash is hs: where it stands and how it leans.
struct FloorStem { angle: f32, dir: vec3<f32>, lean: f32, tall: f32, root: vec3<f32> };
fn floorStem(form: FloorForm, hs: u32, st: u32, turn: f32, tall: f32, spread: f32, at: vec3<f32>, east: vec3<f32>, north: vec3<f32>) -> FloorStem {
    let angle = turn + f32(st) * GOLDEN + (u01(hs) - 0.5) * 0.9;
    let dir = cos(angle) * east + sin(angle) * north;
    let lean = mix(form.lean.x, form.lean.y, u01(pcg(hs + 1u)));
    let sTall = tall * mix(0.72, 1.1, u01(pcg(hs + 2u)));
    return FloorStem(angle, dir, lean, sTall, at + dir * (spread * 0.4 * u01(pcg(hs + 3u))));
}
// A stem's card (KIND.CARD): one strip along it, as wide as its leaves spread, painted with them (shadeBlade
// floorCardFill). Its width (m), and its outline and leaf pairs as a byte (crowd: pairs, outline << 5; vsMain
// floorCardProfile: 0 a fern's, 1 bracken's, 2 a shoot's or cane's, 3 a palm's).
fn floorCardWidth(f: FloorForm, sTall: f32) -> f32 {
    if (f.arrange == 1u) { return 1.7 * sTall * f.leaf.x; }
    return 2.0 * f.leaf.y + select(0.0, 0.35 * sTall, f.twigs > 0u);
}
fn floorCardCode(f: FloorForm) -> f32 {
    var outline = 2u;
    if (f.arrange == 1u) { outline = select(select(0u, 3u, f.profile >= 0.28), 1u, f.profile >= 0.4); }
    let pairs = select(max(f.perStem / 2u, 2u), max(f.perStem * (1u + f.twigs) / 2u, 2u), f.arrange == 0u);
    return f32(min(pairs, 31u) | (outline << 5u)) / 255.0;
}
// A floor plant's leaf j of the shoot whose hash is hs: its hash, and its own rank (chooseBlade, rule 3); a fern's
// leaflets ranked in pairs.
fn floorLeafHash(hs: u32, j: u32) -> u32 { return pcg(hs + (j + 5u) * 0x85EBCA77u); }
fn floorLeafRank(hs: u32, j: u32, paired: bool) -> f32 {
    return select(u01(pcg(floorLeafHash(hs, j) + 4u)), u01(pcg(hs + (j / 2u + 40u) * 0x27D4EB2Du)), paired);
}
`;
const FLOOR_PLANT_WGSL = /* wgsl */`
        if (builtPlant) {
            let form = floorForm(floorCode, r2);
            let stems = form.stems;
            let perStem = form.perStem;
            let twigs = form.twigs;
            let paired = form.arrange == 1u;
            let light = step3(0.08, 0.35, ecoHere.y);
            // Berries where light reaches the floor (along the stems, or at their tips); a flower atop each stem.
            let hb = pcg(h5 + 51u);
            var fruits = 0u;
            if (form.fruit == 1u || form.fruit == 2u) {
                fruits = select(0u, select(1u + u32(u01(hb) * 2.99), 2u + u32(u01(hb) * 3.99), form.fruit == 2u), u01(pcg(hb)) < form.fruitChance * light);
            }
            // Leaves made: those it can show while its patch keeps its distance step (reachD), by its largest leaf;
            // chooseBlade thins them further by their rank as they come under a few pixels (rule 3), and they go under
            // LEAF_FULL pixels as its cards come.
            let leafMost = select(form.leaf.y, tall * 1.25 * form.leaf.x, paired) * 1.2;
            let leavesShare = floorLeafShare(leafMost, reachD);
            let nearEnough = floorPixels(leafMost, reachD) > ${n(LEAF_GONE)};
            // Its cards (a strip a stem: floorCardWidth) where its leaves can fall under LEAF_FULL pixels in this step (a
            // patch is made again 15 % nearer or farther). A leaf on a stalk alone (an aroid's) is its own card.
            // (A whorl at its foot, a bluebell's leaves, is drawn as its leaves: no card along its stalk.)
            let cardsWanted = !(form.arrange == 2u && (form.perStem == 1u || form.tFrom < 0.2))
                && floorPixels(0.5 * floorCardWidth(form, tall * 0.72), distance * 1.2) < ${n(LEAF_FULL)} * 1.1;
            var leaves = 0u;
            if (nearEnough) {
                for (var st = 0u; st < stems; st++) {
                    let hs = pcg(h5 + (st + 1u) * 0x9E3779B9u);
                    for (var j = 0u; j < perStem; j++) { leaves += select(0u, 1u, floorLeafRank(hs, j, paired) < leavesShare); }
                    if (form.fruit == 3u && u01(pcg(hs + 60u)) < form.fruitChance * step3(0.02, 0.2, ecoHere.y)) { fruits++; }
                }
            }
            // Its stems and twigs (a few millimetres thick) while it can come within half the distance where a blade is under
            // a pixel; past it its leaves alone (chooseBlade narrows the stems out before).
            let withStems = reachD < ${n(STEMS_TO)} * frame.dist.w;
            let parts = select(0u, stems * (1u + twigs), withStems) + leaves + fruits;
            let plantRecords = select(0u, parts, nearEnough) + select(0u, stems, cardsWanted);
            if (plantRecords == 0u) { continue; }
            let first = atomicAdd(&control[CTRL_STORE], plantRecords);
            if (first + plantRecords > STORE_CAP) { incomplete(at); continue; }
            let shade = mix(0.85, 1.15, r) * grow.tone;
            let leafC = form.leafC * shade;
            let stemC = form.stemC;
            let swayP = fract(n1.z + r * 1.2 / 6.2831853);
            var k = 0u;
            var tipOf = place.rel;
            if (nearEnough) {
                for (var st = 0u; st < stems; st++) {
                    let hs = pcg(h5 + (st + 1u) * 0x9E3779B9u);
                    let fs = floorStem(form, hs, st, clumpTurn, tall, spread, place.rel, east, north);
                    let angle = fs.angle;
                    let sLean = fs.lean;
                    let sTall = fs.tall;
                    let stemRoot = fs.root;
                    let stem = floorTwig(stemRoot, up, fs.dir, angle, sTall, sLean);
                    if (st == 0u) { tipOf = twigAt(stem, 1.0); }
                    if (withStems) {
                        writeRecord(first + k, stemRoot - origin, at, angle, sTall, form.stemWidth, sLean, 0.5, ${KIND.STEM}u,
                            stemC, u01(hs), leafC, 1.0, rank, tuftScale, n2.xy, r2, swayP, clump, 0.0, 0u);
                        k++;
                        // A bilberry shoot branches: two twigs out from its upper half to either side, held out level.
                        for (var tw = 1u; tw <= twigs; tw++) {
                            let tg = floorSideTwig(stem, hs, tw, up, east, north);
                            writeRecord(first + k, tg.root - origin, at, tg.angle, tg.tall, 0.0018, tg.lean, 0.5, ${KIND.STEM}u,
                                stemC, u01(pcg(hs + tw)), leafC, 1.0, rank, tuftScale, n2.xy, r2, swayP, clump, 0.0, 0u);
                            k++;
                        }
                    }
                    for (var j = 0u; j < perStem; j++) {
                        let leafRank = floorLeafRank(hs, j, paired);
                        if (leafRank >= leavesShare) { continue; }
                        let hj = floorLeafHash(hs, j);
                        var side = select(-1.0, 1.0, (j & 1u) == 0u);
                        // Which of the shoot's twigs the leaf is on (0: the shoot itself), and where along it.
                        let tw = j % (1u + twigs);
                        let onTwig = f32(j / (1u + twigs));
                        let ofTwig = f32((perStem + twigs - tw) / (1u + twigs));
                        var t = select(0.25, form.tFrom, tw == 0u) + select(0.73, 0.98 - form.tFrom, tw == 0u) * (onTwig + 0.5) / max(ofTwig, 1.0);
                        var len = mix(form.leaf.x, form.leaf.y, u01(hj));
                        if (paired) {
                            // Leaflets in pairs along the frond, by its profile: longest a third of the way up (a fern) or
                            // at its foot (bracken).
                            let pair = (f32(j / 2u) + 0.5) / f32(perStem / 2u);
                            t = 0.2 + 0.77 * pair;
                            len = sTall * form.leaf.x * sin(3.14159 * (form.profile + (0.96 - form.profile) * pair)) * mix(0.85, 1.1, u01(hj));
                        }
                        if (form.arrange == 2u) { t = form.tFrom; }
                        let wid = len * form.leafWidth;
                        let lLean = mix(form.leafLean.x, form.leafLean.y, u01(pcg(hj + 1u)));
                        var on = stem;
                        if (tw != 0u) { on = floorSideTwig(stem, hs, tw, up, east, north).twig; }
                        let pt = twigAt(on, t);
                        let tangent = twigTangent(on, t);
                        let flat = tangent - up * dot(tangent, up);
                        let along = select(on.dir, normalize(flat), length(flat) > 1.0e-3);
                        var out = normalize(cross(up, along) * side + along * form.forward);
                        if (form.arrange == 2u) {
                            // A whorl at the stem's top: leaves all round it, or one held out along a leaf stalk.
                            let a = angle + (f32(j) + 0.5) * 6.2831853 / f32(perStem);
                            out = select(cos(a) * east + sin(a) * north, along, perStem == 1u);
                        }
                        let leafAngle = atan2(dot(out, north), dot(out, east)) + (u01(pcg(hj + 2u)) - 0.5) * form.jitter;
                        // Leaves thin out far off by their own rank (chooseBlade, rule 3); paired leaflets together.
                        // A fern's leaflet is a pinna, its lobes painted on it (KIND.PINNA: shadeBlade floorCardFill).
                        let pinna = form.pinnules > 0u;
                        writeRecord(first + k, pt - origin, at, leafAngle, len, wid, lLean,
                            select(0.5, f32(min(form.pinnules, 31u) | (2u << 5u)) / 255.0, pinna), select(${KIND.LEAF}u, ${KIND.PINNA}u, pinna),
                            leafC * mix(0.88, 1.12, u01(pcg(hj + 3u))), u01(hj), leafC, 1.0, rank, tuftScale, n2.xy, r2, swayP, clump,
                            leafRank, 6u);
                        k++;
                    }
                    if (form.fruit == 3u && u01(pcg(hs + 60u)) < form.fruitChance * step3(0.02, 0.2, ecoHere.y)) {
                        // A flower atop the stem (a meadow's flower: its head a disc, thinning far off as they do).
                        writeRecord(first + k, stemRoot - origin, at, angle, sTall * 1.04, form.fruitSize, sLean * 0.5, 0.5, form.fruitKind,
                            select(form.fruitC, form.fruitAlt, u01(pcg(h5 + 81u)) < form.fruitAltShare) * mix(0.9, 1.1, u01(pcg(hs + 61u))), u01(hs), leafC, 1.0, rank, tuftScale, n2.xy, r2, swayP, clump,
                            u01(pcg(hs + 62u)), 4u);
                        k++;
                    }
                }
                if (form.fruit == 1u || form.fruit == 2u) {
                    for (var b = 0u; b < fruits; b++) {
                        let hbb = pcg(hb + (b + 7u) * 0x9E3779B9u);
                        let atTips = form.fruit == 2u;
                        let jitter = (vec3<f32>(u01(hbb), u01(pcg(hbb)), u01(pcg(hbb + 1u))) - 0.5) * select(0.06, 0.02, atTips);
                        let pt = select(mix(place.rel, tipOf, mix(0.45, 0.85, u01(pcg(hbb + 2u)))), tipOf, atTips) + jitter;
                        // Some still unripe (red), most ripe.
                        let ripe = select(vec3<f32>(0.30, 0.03, 0.025), form.fruitC, u01(pcg(hbb + 4u)) < 0.8 || atTips);
                        writeRecord(first + k, pt - origin, at, u01(hbb) * 6.2831853, 0.004, form.fruitSize, 0.0, 0.5, ${KIND.BERRY}u,
                            ripe * mix(0.85, 1.15, u01(pcg(hbb + 3u))), u01(hbb), leafC, 1.0, rank, tuftScale, n2.xy, r2, swayP, clump, 0.0, 0u);
                        k++;
                    }
                }
            }
            if (cardsWanted) {
                // Each stem as one card along it, as wide as its leaves spread, painted with them (KIND.CARD): the plant
                // keeps its outline of fronds, shoots or canes where its leaves are too small to draw one by one.
                let code = floorCardCode(form);
                for (var st = 0u; st < stems; st++) {
                    let hs = pcg(h5 + (st + 1u) * 0x9E3779B9u);
                    let fs = floorStem(form, hs, st, clumpTurn, tall, spread, place.rel, east, north);
                    writeRecord(first + k, fs.root - origin, at, fs.angle, fs.tall, floorCardWidth(form, fs.tall), fs.lean, code, ${KIND.CARD}u,
                        leafC, u01(hs), leafC, 1.0, rank, tuftScale, n2.xy, r2, swayP, clump, u01(pcg(hs + 70u)), 0u);
                    k++;
                }
            }
            continue;
        }
`;

/** Compute: patches about the camera, then tufts in them. */
/**
 * skip: for measuring only, parts left out (tools/perf/grass/scatterParts.mjs): tuft (all after the rank test), height
 * (the finest heights, not the drawn triangles), growth (one fixed meadow), noise (value noise constant), clump,
 * drawn (patches on the finest loaded tiles).
 */
/** fullSlant: the sine of the sight line's elevation at which blades stand at full density (densityAt). */
/** ecology: the ecology field is bound (light under the canopy: core/world/ecology). */
/** props: the ground layer's props scatter too (groundProps.wgsl.js propsMain; needs ecology). forestShadow: the forest's
 * shadows are bound (core/renderer/forest/forestShadow.wgsl.js). */
export function buildGrassComputeWGSL({ faceSizeMeters, biome, skip = {}, segments = LOD_SEGMENTS, fullSlant = 0.9, ecology = false, props = false, forestShadow = false }) {
    const L = lattices(faceSizeMeters);
    const W = GROUND_WIDE_LAYERS;
    const [b0, b1, b2] = LOD_CAPACITY;
    return /* wgsl */`${FRAME_WGSL}${ECOLOGY_LATTICE_WGSL}${WAVE_WGSL}${GRASS_HUE_WGSL}
alias h = f32; alias h2 = vec2<f32>; alias h3 = vec3<f32>;
${GROUND_LIGHT_WGSL}
${GRASS_CANOPY_WGSL}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(2) var<storage, read_write> patches: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> control: array<atomic<u32>>;
// The cache: tufts' blades as offsets from their patch, both halves (this frame's, last frame's).
@group(0) @binding(4) var<storage, read_write> store: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read_write> args: array<u32>;
// The blades drawn this frame, by band, as the vertex shader takes them (3 x vec4<u32>: chooseBlade).
@group(0) @binding(7) var<storage, read_write> drawn: array<vec4<u32>>;
// The patches of this frame and of the last, by key (key, key, stamp, stamp, slot; 8 words), both halves.
@group(0) @binding(8) var<storage, read_write> patchHash: array<atomic<u32>>;
// The faces about the camera, the loaded and drawn tiles' tables, the heights: the shared ground (drawnGround.wgsl.js).
${buildDrawnGroundWGSL({ frame: [0, 9], loaded: [0, 1], visible: [0, 6], height: [1, 0] })}
// The shared wind's gusts (wind.wgsl.js).
${buildWindWGSL({ binding: [0, 10] })}
@group(1) @binding(1) var tileNormals: texture_2d_array<f32>;
@group(1) @binding(2) var climateMap: texture_2d_array<f32>;
@group(1) @binding(3) var groundSurface: texture_2d_array<f32>;
@group(1) @binding(4) var wideSampler: sampler;
@group(1) @binding(5) var clampSampler: sampler;
${buildTerrainLightWGSL(1, 6, 7)}
@group(1) @binding(8) var tileBeds: texture_2d_array<f32>;
@group(1) @binding(9) var grassGrain: texture_2d<f32>;
@group(1) @binding(10) var grassPortraits: texture_2d_array<f32>;
${ecology ? `// The ecology field (core/world/ecology/ecologyField.wgsl.js): the forest's shade on the blades' light.
${buildEcologyReadWGSL({ a: [1, 11], b: [1, 12], layers: [0, 11], withPatch: true, nearShadowCode: forestShadow ? buildForestShadowWGSL({frame:[1,13],map:[1,14],sampler:[1,15]}) : null })}
// What grows on a stand's floor under its canopy (ecology.json ground types: GrassPass.js floorCommunity): per stand
// (its id, first entry, entries), per entry (FLOOR code, weight, light from, light to).
struct FloorCommunity {
    head: vec4<u32>,
    stands: array<vec4<u32>, ${FLOOR_STANDS}>,
    entries: array<vec4<f32>, ${FLOOR_ENTRIES}>,
    extras: array<vec4<f32>, ${FLOOR_STANDS}>,   // per stand: its pools' share of the ground, 0, 0, 0
};
@group(0) @binding(12) var<uniform> community: FloorCommunity;
fn floorEntryWeight(e: vec4<f32>, light: f32) -> f32 {
    return e.y * step3(e.z - 0.05, e.z + 0.05, light) * (1.0 - step3(e.w - 0.05, e.w + 0.05, light));
}
// The stand's ground plants' total weight in this light (the share of the sun the canopy lets through), and one of them
// by u (0..1 of that total): (total, code).
fn floorPick(stand: u32, light: f32, u: f32) -> vec2<f32> {
    for (var s = 0u; s < community.head.x; s++) {
        let st = community.stands[s];
        if (st.x != stand) { continue; }
        var total = 0.0;
        for (var k = 0u; k < st.z; k++) { total += floorEntryWeight(community.entries[st.y + k], light); }
        var pick = u * total;
        for (var k = 0u; k < st.z; k++) {
            let e = community.entries[st.y + k];
            let w = floorEntryWeight(e, light);
            if (pick < w) { return vec2<f32>(total, e.x); }
            pick -= w;
        }
        return vec2<f32>(total, 0.0);
    }
    return vec2<f32>(0.0);
}
${FLOOR_OPEN_WGSL}
// The share of a stand's ground under open water (a mire's pools: floorLayers.js floorPool).
fn floorPoolShare(stand: u32) -> f32 {
    for (var s = 0u; s < community.head.x; s++) {
        if (community.stands[s].x == stand) { return community.extras[s].x; }
    }
    return 0.0;
}
${floorPoolWGSL('ecoNoise3')}
// An open community's word (floorLayers.js floorOpenWord: its cover class + 1, where its habitat begins), or 0 for a
// stand of trees.
fn floorOpenClass(stand: u32) -> u32 {
    for (var s = 0u; s < community.head.x; s++) {
        if (community.stands[s].x == stand) { return community.stands[s].w; }
    }
    return 0u;
}
// The landscape's share of a cover class here (ecologyRegistry.js ECO_COVER_CLASSES: grass, forest, marsh, tundra,
// snow, sand, rock): where an open community grows, it grows as much as its class holds.
fn floorClassShare(g: Growth, open: u32) -> f32 {
    switch (floorOpenClassOf(open)) {
        case 1u: { return g.grass + g.dry + g.sparse; }
        case 2u: { return g.forest; }
        case 3u: { return g.mire; }
        case 4u: { return g.tundra; }
        case 6u: { return g.sand; }
        default: { return 0.0; }
    }
}
// The most weight the stand's ground plants have in any light (all of them: a bound).
fn floorMost(stand: u32) -> f32 {
    for (var s = 0u; s < community.head.x; s++) {
        let st = community.stands[s];
        if (st.x != stand) { continue; }
        var total = 0.0;
        for (var k = 0u; k < st.z; k++) { total += community.entries[st.y + k].y; }
        return total;
    }
    return 0.0;
}
// How far a place is its stand's floor, by the canopy's cover: wherever its trees stand at all (an open pine heath's
// floor is the heath's between its crowns too).
fn floorPresence(cover: f32) -> f32 { return step3(0.05, 0.3, cover); }` : ''}

const CELLS: u32 = ${CELLS}u;
const PATCH_LEVELS: u32 = ${PATCH_LEVELS}u;
const MAX_PATCHES: u32 = ${MAX_PATCHES}u;
const STORE_CAP: u32 = ${STORE_CAP}u;
const HASH_CAP: u32 = ${HASH_CAP}u;
const CTRL_STORE: u32 = ${CTRL.STORE}u;
const CTRL_COPIED: u32 = ${CTRL.COPIED}u;
const CTRL_WHY: u32 = ${CTRL.WHY}u;
const CTRL_SPLIT: u32 = ${CTRL.SPLIT}u;
const CTRL_GEN: u32 = ${CTRL.GEN}u;
const CTRL_PERSIST: u32 = ${CTRL.PERSIST}u;
const CTRL_GENLIST: u32 = ${CTRL.GENLIST}u;
const CTRL_REMAP: u32 = ${CTRL_REMAP}u;
const BAND0: u32 = ${b0}u;
const BAND1: u32 = ${b1}u;
const BAND2: u32 = ${b2}u;
const MAX_H: f32 = ${n(MAX_HEIGHT)};
const MAX_W: f32 = ${n(MAX_WIDTH)};
const FIELDS = ${v2(L.over(L.fields[0]))};
const FIELDS_WIDE = ${v2(L.over(L.fields[1]))};
const MOSAIC = ${v2(L.over(L.mosaic))};
const GOLDEN: f32 = 2.39996323;
${GRAIN_LATTICES.map((n, i) => `const GRAIN${i} = ${v2(n.map(x => x / GRAIN_WRAP_M))};`).join('\n')}

${GRASS_PORTRAIT_WGSL.replace(/fn portraitTap\(s: sampler, uv: vec2<f32>, layer: i32, dpx[\s\S]*?\n}\n/, '').replace(/\/\/ x: the structure[\s\S]*$/, '')}
const GRAIN0_TURN: f32 = ${n(Math.atan2(GRAIN_LATTICES[0][1], GRAIN_LATTICES[0][0]))};
// The field as the ground wears it at a place of the face (terrainPass.wgsl.js): its portrait seen from the camera
// (grassPortraits.js), and the tussocks' grain, over a footprint (m). rel: from the camera; fx, fy: the face's x and y
// on the level.
fn grainAt(q: vec2<f32>, rel: vec3<f32>, fx: vec3<f32>, fy: vec3<f32>, footprint: f32, distance: f32) -> vec3<f32> {
    let p = q - ${GRAIN_WRAP_M}.0 * floor(q / ${GRAIN_WRAP_M}.0);
    let away = rel / max(length(rel), 0.01);
    let azimuth = atan2(dot(away, fy), dot(away, fx)) - GRAIN0_TURN;
    let slant = max(-dot(away, frame.up.xyz), 0.02);
    let g0 = grassPortraitLevel(wideSampler, turnedUv(GRAIN0, p), slant, azimuth, log2(max(footprint / ${n(PORTRAIT_PERIOD_M / PORTRAIT_SIZE)}, 1.0))).rgb;
    let g1 = textureSampleLevel(grassGrain, wideSampler, turnedUv(GRAIN1, p), log2(max(footprint / ${n(GRAIN_WRAP_M / Math.hypot(...GRAIN_LATTICES[1]) / GRAIN_SIZE)}, 1.0))).rgb;
    let keep = 1.0 + 1.4 * smoothstep(40.0, 220.0, distance);
    return max(vec3<f32>(1.0) + keep * (g0 * mix(vec3<f32>(1.0), g1, 0.75) - 1.0), vec3<f32>(0.15));
}
${biome ? biomeCoverWGSL(biome) : ''}

// The texel centres of a tile's edges lie on its edges.
fn texelUv(local: vec2<f32>) -> vec2<f32> {
    let size = vec2<f32>(textureDimensions(tileNormals));
    return (clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * (size - 1.0) + 0.5) / size;
}
${GROUND_SINE_WGSL}


fn turnedUv(m: vec2<f32>, p: vec2<f32>) -> vec2<f32> { return vec2<f32>(dot(m, p), m.x * p.y - m.y * p.x); }
fn lieOf(uv: vec2<f32>, variants: f32) -> vec2<f32> {
    var p = fract(floor(uv).xyx * 0.1031);
    p += dot(p, p.yzx + 33.33);
    let k = fract((p.x + p.y) * p.z) * variants;
    return vec2<f32>(floor(k), select(-1.0, 1.0, fract(k) < 0.5));
}

// Value noise: the wind's gusts, flower patches.
${FIELD_NOISE_WGSL}
fn vnoise(p: vec2<f32>, seed: u32) -> f32 {
    ${skip.noise ? 'return 0.5;' : ''}
    let i = floor(p);
    let f = p - i;
    let u = f * f * (3.0 - 2.0 * f);
    let k = vec2<u32>(vec2<i32>(i) + vec2<i32>(1 << 20));
    let a = u01(hash3(k.x, k.y, seed));
    let b = u01(hash3(k.x + 1u, k.y, seed));
    let c = u01(hash3(k.x, k.y + 1u, seed));
    let e = u01(hash3(k.x + 1u, k.y + 1u, seed));
    return mix(mix(a, b, u.x), mix(c, e, u.x), u.y);
}

// What the ground is at a place, as the terrain draws it, reduced to what grows there.
struct Growth {
    grass: f32, dry: f32, forest: f32, tundra: f32, marsh: f32, sparse: f32, sand: f32,
    // (The landscape's whole marsh share, its bare peat too: what a mire's own community grows over.)
    mire: f32,
    lush: f32, lively: f32, tall: f32, temp: f32, wet: f32, slope: f32, dryness: f32,
    tone: vec3<f32>,
};
fn growthAt(layer: i32, local: vec2<f32>, q: vec2<f32>, elevation: f32) -> Growth {
    var g: Growth;
    let uv = texelUv(local);
    let up = frame.up.xyz;
    // The ground's own slope (the normal texture's alpha, as the terrain reads it for what the ground is made of:
    // tileNormalBand.js), not the light's normal, which fades to the smooth base heights near the tile's edges; and its
    // wetness from the drainage, where the terrain has it (the blue).
    let groundSample = textureSampleLevel(tileNormals, clampSampler, uv, layer, 0.0);
    let groundSine = groundSineOf(groundSample);
    let level = sqrt(max(1.0 - groundSine * groundSine, 0.0));
    let slope = 1.0 - level;
    g.slope = slope;
    let fa = textureSampleLevel(groundSurface, wideSampler, turnedUv(FIELDS, q), ${W.fields}, 0.0);
    let fb = textureSampleLevel(groundSurface, wideSampler, turnedUv(FIELDS_WIDE, q), ${W.fields}, 0.0);
    let b = saturate(fa + 0.7 * (fb - 0.5));
    let wideBend = (fb.xw - 0.5) * 160.0;
    let at = turnedUv(MOSAIC, q + wideBend);
    let lie = lieOf(at, ${GROUND_WIDE[0].variants}.0);
    let a = textureSampleLevel(groundSurface, wideSampler, at * lie.y, ${W.masks} + i32(lie.x), 0.0);
    let edge = 0.6 * (a.x - 0.5) + 0.5 * (b.y - 0.5) + 0.35 * (a.y - 0.5);
    g.lush = b.x;
    g.lively = 0.6 * b.z + 0.4 * a.z;
    // Patches of taller growth a field wide, where the ground is lush.
    g.tall = step3(0.50, 0.76, 0.55 * a.x + 0.45 * b.x);
    // The terrain's broad colour (terrainPass.wgsl.js tone).
    g.tone = (1.0 + 0.34 * (b.x - 0.5) + 0.40 * (a.x - 0.5) + 0.22 * (b.w - 0.5)) * vec3<f32>(1.0 + 0.16 * (b.w - 0.5), 1.0, 1.0 - 0.18 * (b.w - 0.5));
    ${biome ? `
    let climate = textureSampleLevel(climateMap, clampSampler, uv, layer, 0.0);
    g.temp = climate.r;
    g.wet = climate.g;
    let ice = ${unpackBiomeIceWGSL};
    let cover = biomeCover(climate.r, climate.g, sqrt(max(1.0 - level * level, 0.0)), elevation, edge, groundWetOf(groundSample));
    let dryGrass = step3(0.38, 0.73, a.w * 0.45 + b.w * 0.55 + 0.35 * slope + (0.55 - climate.g) * 0.95);
    g.dryness = dryGrass;
    let litter = mix(0.78, 1.0, step3(0.3, 0.7, a.x * 0.5 + b.x * 0.5));
    let shortGrass = cover.grass + cover.forest * (1.0 - litter);
    let bare = 0.42 * step3(0.64, 0.85, 0.6 * a.y + 0.4 * b.y + slope);
    let gravel = step3(0.075, 0.25, slope) * step3(0.36, 0.72, 0.6 * a.z + 0.4 * b.y);
    let peat = mirePeat(groundWetOf(groundSample), 0.64 * a.y + 0.36 * b.x);
    let open = 1.0 - ice;
    let turf = shortGrass * (1.0 - bare) * (1.0 - gravel) * open;
    g.grass = turf * (1.0 - dryGrass);
    g.dry = turf * dryGrass;
    g.forest = cover.forest * litter * open;
    g.tundra = cover.tundra * open;
    g.marsh = cover.marsh * (1.0 - peat) * open;
    g.mire = cover.marsh * open;
    g.sparse = shortGrass * (bare + 0.35 * gravel) * open;
    g.sand = cover.sand * open;` : `
    // No landscape rules: grass where the ground is not steep, drier where the fields say so.
    g.temp = 0.55;
    g.wet = 0.5;
    let turf = 1.0 - step3(0.15, 0.31, slope + 0.16 * edge);
    let dry = step3(0.39, 0.75, a.w * 0.45 + b.w * 0.55 + 0.35 * slope);
    g.dryness = dry;
    g.grass = turf * (1.0 - dry);
    g.dry = turf * dry;`}
    return g;
}

// The patch grid of each face: patches near enough and in view, with their tile.
@compute @workgroup_size(64)
fn patchesMain(@builtin(global_invocation_id) id: vec3<u32>) {
    let slot = id.z;
    if (slot >= ground.tables.x) { return; }
    let F = ground.faces[slot];
    let half = F.anchor.w;
    let side = 2 * half;
    if (id.x >= u32(side * side)) { return; }
    let d = vec2<i32>(i32(id.x) % side, i32(id.x) / side) - half;
    let P = F.anchor.xy + d;
    let edge = 1 << (ground.tables.y + PATCH_LEVELS);
    if (any(P < vec2<i32>(0)) || any(P >= vec2<i32>(edge))) { return; }
    // Far off one workgroup takes a block of 2 x 2 or 4 x 4 patches, aligned on the face (the same blocks however the
    // camera moves, and the same lattice points in them): enough tufts to fill its threads. Every patch of a block
    // decides alike, by the level distance to the block's middle; only the block's first patch goes on.
    var span = 1;
    for (var s = 4; s >= 2; s /= 2) {
        let B = P & vec2<i32>(~(s - 1));
        let mid = groundPlace(F, vec2<f32>(B - F.anchor.xy) + 0.5 * f32(s), 0.0).rel;
        let flat = length(mid - frame.up.xyz * dot(mid, frame.up.xyz));
        if (flat > frame.dist.x * select(0.17, 0.38, s == 4)) { span = s; break; }
    }
    if (any((P & vec2<i32>(span - 1)) != vec2<i32>(0))) { return; }
    let sf = f32(span);
    let reach = F.dv.w * 0.75 * sf;
    let sea = groundPlace(F, vec2<f32>(d) + 0.5 * sf, 0.0);
    // Level distance first: nothing to read for most of the grid.
    let level = sea.rel - frame.up.xyz * dot(sea.rel, frame.up.xyz);
    if (length(level) - reach > frame.dist.x) { return; }
    let face = u32(F.anchor.z);
    let p = vec2<u32>(P);
    // (A tile beside the view, not drawn: its finest loaded heights, as mesh level 0.)
    var tile = ${skip.drawn ? 'vec4<i32>(groundTileOver(face, p), 0, 0)' : 'groundDrawnOver(face, p)'};
    tile.w = max(tile.w, 0);
    if (tile.x < 0) { return; }
    let up = u32(tile.z);
    let part = vec2<f32>((p >> vec2<u32>(u32(tile.y))) & vec2<u32>((1u << up) - 1u)) / f32(1u << up);
    let h = groundDrawnHeight(tile.x & 4095, up, part, u32(tile.w), groundInTile(p, u32(tile.y), vec2<f32>(0.5 * sf)));
    if (h < frame.camera.w) { return; }
    let rel = sea.rel + h * sea.up;
    let distance = length(rel);
    if (distance - reach > frame.dist.x) { return; }
    // Kept: in view or near it (about 10 degrees around), so that turning does not make everything anew. What is drawn
    // of it is decided blade by blade (selectMain).
    let centre = rel + frame.up.xyz * 0.7;
    let radius = reach + 2.4 + 0.18 * distance;
    for (var k = 0; k < 5; k++) {
        if (dot(frame.planes[k].xyz, centre) + frame.planes[k].w < -radius) { return; }
    }
    let slotOut = atomicAdd(&control[0], 1u);
    if (slotOut >= MAX_PATCHES) { return; }
    var land = landLightAt(frame.camera.xyz + rel, clampSampler);
    var shelter = 1.0;
    var gap = 1.0;
    var crownT = 1.0;
    ${ecology ? `// Under a forest (none until one is made, or the mock forest): its shade on the patch, at the blades' height, and
    // its shelter from the wind (the air under a closed canopy moves at a fraction of the open wind's speed).
    let patchEco = ecologyAtPatch(face, p, vec2<f32>(0.5 * sf));
    let canopyPatch = canopyLight(patchEco, dot(frame.up.xyz, frame.sunDir.xyz), 0.0);
    shelter = 1.0 - 0.75 * step3(0.1, 0.7, patchEco.cover);
    // Its canopy's gap fraction and its crowns' transmission: each blade's sun fleck (canopyDapple, chooseBlade).
    gap = canopyGap(patchEco);
    crownT = canopyCrownTransmission(patchEco, dot(frame.up.xyz, frame.sunDir.xyz));
    // Where the forest's cascades hold every tree (nearShadowCoverage), its own shadows, with their sun flecks, replace
    // the canopy's broad light, and the blades' and props' dapple goes neutral (gap and transmission 1).
    let nearCover = nearShadowCoverage(rel);
    land *= vec2<f32>(mix(canopyPatch.x, nearShadowAt(rel), nearCover), canopyPatch.y);
    gap = mix(gap, 1.0, nearCover);
    crownT = mix(crownT, 1.0, nearCover);` : ''}
    let packedD = u32(d.x + 32768) | (u32(d.y + 32768) << 16u);
    let headY = slot | (u32(tile.y) << 4u) | (up << 8u) | (u32(tile.w) << 12u) | (u32(span) << 16u);
    let nearest = max(distance - reach, 0.0);
    // Distance in steps of 15 %: a patch's tufts are made again when it moves to another step.
    let bucket = u32(clamp(floor(log(max(nearest, 2.0)) / log(1.15)), 0.0, 63.0));
    // Where blades seen from above are thickened (densityAt, to 1.5 frame.dist.w), the camera's height over the patch
    // in steps of 20 % (1 from 0.4 m): its tufts are made for a step higher than the camera is (generateMain), and made
    // again when it rises past that or sinks two steps. Farther, 0: the height does not matter.
    let above = max(-dot(rel, frame.up.xyz), 0.0);
    let heightStep = select(0u, u32(clamp(floor(log(max(above, 0.4) / 0.4) / log(1.2)) + 1.0, 1.0, 30.0)),
        nearest < 1.5 * frame.dist.w);
    patches[slotOut * 4u] = vec4<u32>(packedD, headY, u32(tile.x), bitcast<u32>(nearest));
    patches[slotOut * 4u + 1u] = vec4<u32>(bitcast<u32>(F.na.w / f32(CELLS * CELLS)), pack2x16unorm(land), bucket, 0u);
    // The block's corner at the drawn height of its middle, from the camera: its tufts are kept as offsets from it, small
    // enough for half floats (selectMain). The height is the drawn mesh's, which the patch's stamp holds alike.
    // In view this frame: a ball about every blade's middle with selectMain's margin (relief across the block at most
    // its reach). Out of it, its blades' records are not read further.
    var seen = 1u;
    for (var k = 0; k < 5 && frame.cache.z == 0u; k++) {
        if (dot(frame.planes[k].xyz, rel) + frame.planes[k].w < -(2.0 * reach + 0.5 * MAX_H + 1.6)) { seen = 0u; }
    }
    patches[slotOut * 4u + 2u] = vec4<u32>(bitcast<vec3<u32>>(groundPlace(F, vec2<f32>(d), h).rel), seen);
    // The wind's gusts at the block's corners, this frame (the shared wind: wind.wgsl.js, carried with it).
    var g = vec4<f32>(0.0);
    for (var c = 0u; c < 4u; c++) {
        g[c] = windGust(groundPlace(F, vec2<f32>(d) + vec2<f32>(f32(c & 1u), f32(c >> 1u)) * sf, h).rel);
    }
    // The ground's tilt over the block (the drawn heights half a patch apart), its normal's level part (east, north): the
    // canopy lies along the ground, so the far light takes the sight line's slant to it (shadeBlade, as the terrain).
    let hx = groundDrawnHeight(tile.x & 4095, up, part, u32(tile.w), groundInTile(p, u32(tile.y), vec2<f32>(0.5 * sf + 0.5, 0.5 * sf)));
    let hy = groundDrawnHeight(tile.x & 4095, up, part, u32(tile.w), groundInTile(p, u32(tile.y), vec2<f32>(0.5 * sf, 0.5 * sf + 0.5)));
    let stepM = 0.5 * F.dv.w;
    let ex = normalize(F.du.xyz - sea.up * dot(sea.up, F.du.xyz));
    let ey = normalize(F.dv.xyz - sea.up * dot(sea.up, F.dv.xyz));
    let groundN = normalize(sea.up - ex * ((hx - h) / stepM) - ey * ((hy - h) / stepM));
    let tilt = vec2<f32>(dot(groundN, frame.east.xyz), dot(groundN, frame.north.xyz));
    patches[slotOut * 4u + 3u] = vec4<u32>(pack2x16float(g.xy), pack2x16float(g.zw), pack2x16float(tilt), pack4x8unorm(vec4<f32>(shelter, gap, sqrt(crownT), 0.0)));
    // Its entry in this frame's table. If last frame had it alike (the same tile, mesh and distance step, made for a
    // height step the camera has not risen past nor sunk two below), its tufts are carried over (copyMain); else they
    // are made (generateMain).
    let key0 = ((u32(P.x) & 0x1FFFFu) | (face << 17u) | (u32(span) << 20u)) + 1u;
    let key1 = u32(P.y);
    let stamp = (headY & ~15u) | (bucket << 24u);
    // (and the tile's content: made again in place, its tufts are made again: groundTileVersion)
    let stamp1 = u32(tile.x) ^ (groundTileVersion(face, p, tile) << 13u);
    let before = findPrevious(key0, key1);
    var was = NO_ENTRY;
    var alike = false;
    if (before >= 0) {
        was = atomicLoad(&patchHash[u32(before) + 2u]);
        alike = (was & ~HEIGHT_BITS) == stamp && atomicLoad(&patchHash[u32(before) + 3u]) == stamp1;
    }
    let madeStep = (was & HEIGHT_BITS) >> 19u;
    let carried = alike && madeStep >= heightStep && madeStep <= heightStep + 2u;
    let forStep = select(select(min(heightStep + 1u, 31u), 0u, heightStep == 0u), madeStep, carried);
    patches[slotOut * 4u + 1u].z = bucket | (forStep << 8u);
    patches[slotOut * 4u + 1u].w = insertPatch(key0, key1, stamp | (forStep << 19u), stamp1, slotOut);
    if (carried) {
        atomicStore(&control[CTRL_REMAP + atomicLoad(&patchHash[u32(before) + 4u])], slotOut + 1u);
    } else {
        let at = atomicAdd(&control[CTRL_GEN], 1u);
        if (at < MAX_PATCHES) { atomicStore(&control[CTRL_GENLIST + at], slotOut); }
        // Why (counts(), for measuring): new here, its distance or height step nearer or farther, or the ground under
        // it changed.
        var why = 0u;
        if (before >= 0) {
            why = 3u;
            if ((was & 0x00F7FFF0u & ~HEIGHT_BITS) == (stamp & 0x00F7FFF0u) && atomicLoad(&patchHash[u32(before) + 3u]) == stamp1) {
                why = select(2u, 1u, (was >> 24u) > bucket || madeStep < heightStep);
            }
        }
        atomicAdd(&control[CTRL_WHY + why], 1u);
    }
}

fn patchHashIndex(key0: u32, key1: u32) -> u32 {
    return ((key0 * 0x9E3779B1u) ^ (key1 * 0x85EBCA77u) ^ (key0 >> 15u)) & (HASH_CAP - 1u);
}
// The entry's first word, or NO_ENTRY when the table is full.
const NO_ENTRY: u32 = 0xFFFFFFFFu;
// The stamp's bits for the height step its tufts were made for (patchesMain).
const HEIGHT_BITS: u32 = 0x00F80000u;
fn insertPatch(key0: u32, key1: u32, stamp0: u32, stamp1: u32, slot: u32) -> u32 {
    let base = frame.cache.x * HASH_CAP;
    var i = patchHashIndex(key0, key1);
    for (var n = 0u; n < HASH_CAP; n++) {
        let at = (base + i) * 8u;
        let r = atomicCompareExchangeWeak(&patchHash[at], 0u, key0);
        if (r.exchanged) {
            atomicStore(&patchHash[at + 1u], key1);
            atomicStore(&patchHash[at + 2u], stamp0);
            atomicStore(&patchHash[at + 3u], stamp1);
            atomicStore(&patchHash[at + 4u], slot);
            return at;
        }
        // A weak exchange may fail for no reason: the same entry again.
        if (r.old_value != 0u) { i = (i + 1u) & (HASH_CAP - 1u); }
    }
    return NO_ENTRY;
}
// A patch whose blades did not all fit in the store this frame: next frame it is made again, not carried over with
// the hole (a stamp no patch has).
fn incomplete(slot: u32) {
    let entry = patches[slot * 4u + 1u].w;
    if (entry != NO_ENTRY) { atomicStore(&patchHash[entry + 2u], NO_ENTRY); }
}
// Last frame's entry of a patch (its first word), or -1.
fn findPrevious(key0: u32, key1: u32) -> i32 {
    let base = (1u - frame.cache.x) * HASH_CAP;
    var i = patchHashIndex(key0, key1);
    for (var n = 0u; n < 64u; n++) {
        let at = (base + i) * 8u;
        let k0 = atomicLoad(&patchHash[at]);
        if (k0 == 0u) { return -1; }
        if (k0 == key0 && atomicLoad(&patchHash[at + 1u]) == key1) { return i32(at); }
        i = (i + 1u) & (HASH_CAP - 1u);
    }
    return -1;
}

@compute @workgroup_size(1)
fn dispatchMain() {
    let previous = min(atomicLoad(&control[CTRL_PERSIST + 1u - frame.cache.x]), STORE_CAP);
    args[0] = (previous + 255u) / 256u;
    args[1] = 1u;
    args[2] = 1u;
    // The patches to make, each over several workgroups when they are few: walking makes about 15 a frame, and as many
    // workgroups, each a long loop over its lattice, left the GPU nearly idle while the frame waited (1 ms for 2 % of
    // the tufts). Workgroups across a patch's lattice (x), patches (y: at most 65535 a dimension).
    let made = min(atomicLoad(&control[CTRL_GEN]), 65535u);
    let split = select(clamp(256u / max(made, 1u), 1u, 16u), frame.cache.y, frame.cache.y != 0u);
    atomicStore(&control[CTRL_SPLIT], split);
    args[3] = split;
    args[4] = made;
    args[5] = 1u;
}

// The grass field's light about a blade (its root rel from the camera), as the terrain lights the ground's grass past
// the blades (terrainPass.wgsl.js): the canopy along the ground (its normal), seen at the sight line's slant, lit as a
// velvet, with light through it toward the sun, and the canopy's fitted correction (grassCanopyCorrection).
// farC: the ground's grass colour there (sqrt, and how grassy); land: its sun and sky.
fn fieldLight(rel: vec3<f32>, distance: f32, groundN: vec3<f32>, farC: vec4<f32>, land: vec2<f32>) -> vec3<f32> {
    let V = -rel / max(distance, 0.01);
    let up = frame.up.xyz;
    let L = frame.sunDir.xyz;
    let sunUp = dot(up, L);
    let sun = frame.sunColor.rgb;
    let share = farC.a;
    let albedo = farC.rgb * farC.rgb * 0.8;
    let canopySlant = max(dot(V, groundN) / max(dot(up, groundN), 0.3), 0.02);
    let velvet = normalize(V - groundN * dot(V, groundN) + groundN);
    let nC = normalize(groundN + 0.5 * (velvet - groundN));
    let gc = grassCanopy(${n(GRASS_CANOPY.depth)} * share / canopySlant, grassSunDepth(sunUp, share, V, L), ${n(GRASS_CANOPY.ramp)});
    let sunShare = 0.65 * land.x * step3(0.0, 0.25, sunUp);
    let light = lightAt(nC, groundN, up, L, sun, frame.ambient.rgb, 0.8, 1.0, land);
    let away = saturate(-dot(V, L));
    let away2 = away * away;
    let through = ${n(GRASS_CANOPY.back)} * max(-dot(velvet, L), 0.0) + ${n(GRASS_CANOPY.toward)} * away2 * away2 * away;
    let correction = grassCanopyCorrection(canopySlant, dot(V, L), sunUp, distance);
    // As the terrain: where the sight line reaches the ground between the blades it meets soil in their shade
    // (cover: the grass's share of what it meets), and the light through the blades is the grass's share of it.
    let cover = share * (1.0 - gc.z);
    let grass = albedo * mix(gc.x, gc.y, sunShare) * correction;
    let soil = vec3<f32>(0.12, 0.10, 0.07) * (1.0 - 0.45 * share);
    // Against what the terrain draws at the same spot (blades drawn as this, grassRig: GrassPass.teacher = 2): this was
    // 11 % brighter at 10 m, 6 % at 30 m, 3 % at 90 m (the ground's own detail darkens it near): matched in linear light.
    let matched = clamp(0.77 + 0.07 * log(max(distance, 1.0) / 10.0), 0.7, 1.0);
    return (mix(soil, grass, cover) * light
        + sun * land.x * albedo * ${v3(GRASS_CANOPY.tint)} * (${n(GRASS_CANOPY.glow)} * through * cover) * correction) * matched;
}

// A kept blade this frame (copyMain for those carried over, selectMain for those just made): near enough, dense enough
// at its distance, in view; what it is this frame, once per blade (its vertices only build it): grown in by its rank,
// bent by the gusts at its patch's corners (carried with the wind), its tuft's sway and the comb, its colour toward the
// ground's far off. Band 3: not drawn.
// out2: the ground's grass colour here (what a sub-pixel blade is mixed toward: shadeBlade).
struct Chosen { band: u32, out0: vec4<u32>, out1: vec4<u32>, out2: vec4<u32> };
// The share of a floor plant's leaves kept so far off (m), for leaves this long (m): all while one is 3.5 pixels long,
// down to 3 in 10 (rule 3; generateMain makes no more than its patch's distance step can show).
fn floorLeafShare(len: f32, distance: f32) -> f32 {
    let pixels = floorPixels(len, distance);
    return clamp(pixels * pixels / 12.25, 0.3, 1.0);
}
// Pixels a length (m) spans so far off (m), as the blades' distances are measured (frame.dist.w).
fn floorPixels(len: f32, distance: f32) -> f32 { return len * ${n(0.6 / 0.011)} * frame.dist.w / max(distance, 0.01); }
// How much of a floor plant's leaves show at this size in pixels; its cards show the rest (LEAF_FULL, LEAF_GONE).
fn floorLeafFade(pixels: f32) -> f32 { return step3(${n(LEAF_GONE)}, ${n(LEAF_FULL)}, pixels); }
fn chooseBlade(r0: vec4<u32>, r1: vec4<u32>, owner: u32) -> Chosen {
    var chosen = Chosen(3u, vec4<u32>(0u), vec4<u32>(0u), vec4<u32>(0u));
    let offset = vec3<f32>(unpack2x16float(r0.x), unpack2x16float(r0.y).x);
    let rel = bitcast<vec3<f32>>(patches[owner * 4u + 2u].xyz) + offset;
    let distance = length(rel);
    let shape = unpack4x8unorm(r0.z);
    let tallShare = shape.y * shape.y;
    let tall = tallShare * MAX_H;
    let rs = unpack2x16float(r1.z);
    // The sight line's elevation over the level (densityAt): the camera's height over the root.
    let elevation = saturate(-dot(rel, frame.up.xyz) / max(distance, 0.01));
    var keep = distance <= frame.dist.x && rs.x < densityAt(distance, elevation) * rs.y;
    // Seed heads and flowers end where they would be under a pixel.
    let place = unpack4x8unorm(r1.w);
    let v = place.w;
    let look = unpack4x8unorm(r0.w);
    let kindFlags = u32(look.w * 255.0 + 0.5);
    let kind = kindFlags & 15u;
    let rule = (kindFlags >> 5u) & 3u;
    // A tuft's blades give way to its stroke (generateMain) as they fall under a pixel: each tuft on its own, by its
    // distance, the blades narrowing as the stroke widens.
    let stroke = (kindFlags >> 7u) == 1u;
    let handOver = step3(${n(STROKE_FROM)} * frame.dist.w, ${n(STROKE_TO)} * frame.dist.w, distance);
    // (A floor plant's leaves, stems and cards go by their own sizes on screen, below.)
    let tuftBlade = !stroke && rule == 0u && (kind <= 4u || kind == ${KIND.LEAF}u || kind == ${KIND.BERRY}u);
    if (stroke) { keep = keep && handOver > 0.0; }
    if (tuftBlade) { keep = keep && handOver < 1.0; }
    // A floor plant's leaf (rule 3): fewer and larger as they shrink on screen, by their own rank (v), so a plant keeps
    // its cover with a third of its leaves (stochastic simplification). All of them while one is 3.5 pixels long.
    var enlarge = 1.0;
    // A floor plant's stems and twigs (generateMain makes them to STEMS_TO): narrowed out before, so none ends in a line.
    var narrow = 1.0;
    if (kind == ${KIND.STEM}u && !stroke) {
        narrow = 1.0 - step3(${n(STEMS_TO * 0.55)} * frame.dist.w, ${n(STEMS_TO)} * frame.dist.w, distance);
        keep = keep && narrow > 0.0;
    }
    if (rule == 3u) {
        let share = floorLeafShare(tall, distance);
        // Under LEAF_FULL pixels they go by their rank, as their stems' cards come (floorLeafFade).
        keep = keep && v < share * floorLeafFade(floorPixels(tall, distance));
        enlarge = inverseSqrt(share);
    }
    if (kind == ${KIND.CARD}u) {
        // A stem's card: in as its leaves (about half its width long) go, out by its rank as it falls under a pixel.
        let cardWidth = look.x * look.x * MAX_W;
        keep = keep && v < (1.0 - floorLeafFade(floorPixels(0.5 * cardWidth, distance))) * step3(0.5, 1.2, floorPixels(cardWidth, distance));
    }
    let handWidth = select(select(1.0, 1.0 - handOver, tuftBlade), handOver, stroke);
    // (Out over a long way, not in a line: thinner than a pixel they are drawn faint, mixed with the field: shadeBlade.)
    if (rule == 1u) { keep = keep && v < 1.0 - step3(frame.dist.x * 0.1, frame.dist.x * 0.35, distance); }
    if (rule == 2u) { keep = keep && v < 1.0 - step3(frame.dist.x * 0.15, frame.dist.x * 0.55, distance); }
    let middle = rel + frame.up.xyz * (tall * 0.5);
    for (var p = 0; p < 5; p++) {
        if (dot(frame.planes[p].xyz, middle) + frame.planes[p].w < -(tall * 0.7 + 0.15)) { keep = false; }
    }
    if (keep) {
        chosen.band = select(select(2u, 1u, distance < frame.lod.y), 0u, distance < frame.lod.x);
        // What the blade is this frame, once per blade (its vertices only build it): grown in by its rank, bent by
        // the gusts at its owner's corners (carried with the wind), its tuft's sway and the comb, its colour toward
        // the ground's far off.
        let near = unpack4x8unorm(r1.x);
        let farC = unpack4x8unorm(r1.y);
        let head = patches[owner * 4u];
        let gusts = patches[owner * 4u + 3u];
        let tufts = densityAt(distance, elevation) * rs.y;
        let fadeIn = saturate((tufts - rs.x) / max(0.3 * tufts, 1.0e-6));
        // Where in its block the blade stands: its offset along the face's metres per owner (placeAbout), over the
        // block's patches.
        let F = ground.faces[head.y & 15u];
        let toMetres = frame.up.w / F.ca.w;
        let jx = toMetres * (F.du.xyz - F.na.xyz * dot(F.na.xyz, F.du.xyz));
        let jy = toMetres * (F.dv.xyz - F.na.xyz * dot(F.na.xyz, F.dv.xyz));
        let fc = saturate(vec2<f32>(dot(offset, jx) / dot(jx, jx), dot(offset, jy) / dot(jy, jy)) / f32((head.y >> 16u) & 7u));
        let g01 = unpack2x16float(gusts.x);
        let g23 = unpack2x16float(gusts.y);
        let gust = mix(mix(g01.x, g01.y, fc.x), mix(g23.x, g23.y, fc.x), fc.y);
        let push = frame.wind.z * (0.45 + 0.55 * gust);
        let sway = frame.wind.w * wave(frame.sunDir.w, mix(3.2, 5.0, shape.z), shape.w * 6.2831853) * (0.6 + 0.6 * gust)
            * (1.0 - 0.8 * step3(10.0, 35.0, distance));
        let combTurn = (place.x - 0.5) * 2.2;
        let prevailing = frame.wind.xy * cos(combTurn) + vec2<f32>(-frame.wind.y, frame.wind.x) * sin(combTurn);
        // Less of it all under a forest's canopy (the patch's shelter, patchesMain).
        let canopy = unpack4x8unorm(gusts.w);
        // The patch's sun and sky under its canopy; the sun as this blade's fleck of it (canopyDapple), about its mean.
        var land = unpack2x16unorm(patches[owner * 4u + 1u].y);
        ${ecology ? `if (canopy.y < 0.999) {
            let crownT = canopy.z * canopy.z;
            let mean = canopy.y + (1.0 - canopy.y) * crownT;
            let dir = normalize(frame.camera.xyz + rel);
            land.x = saturate(land.x / max(mean, 1.0e-3) * canopyDappleFar(canopy.y, crownT, dir, frame.up.w, frame.sunDir.xyz, distance));
        }` : ''}
        let bend = (frame.wind.xy * push + vec2<f32>(-frame.wind.y, frame.wind.x) * sway + prevailing * (0.12 + 0.35 * place.y)) * canopy.x;
        // (Not for the teacher, frame.cache.w: the field as it is, drawn dense and zoomed in: tools/perf/grass/grassRig.js.)
        let farness = select(0.0, step3(frame.dist.x * 0.3, frame.dist.x * 0.85, distance), (kind <= 2u || kind == ${KIND.LEAF}u || kind == ${KIND.CARD}u || kind == ${KIND.PINNA}u) && frame.cache.w == 0u);
        // Facing (8 bits, as kept), height grown in (12), the ground's tilt east and north (6 each).
        let tilt = clamp(unpack2x16float(patches[owner * 4u + 3u].z), vec2<f32>(-0.95), vec2<f32>(0.95));
        let packedShape = u32(round(shape.x * 255.0)) | (u32(round(saturate(tallShare * fadeIn * enlarge) * 4095.0)) << 8u)
            | (u32(round((tilt.x * 0.5 + 0.5) * 63.0)) << 20u) | (u32(round((tilt.y * 0.5 + 0.5) * 63.0)) << 26u);
        chosen.out0 = vec4<u32>(bitcast<vec3<u32>>(rel), packedShape);
        chosen.out1 = vec4<u32>(pack2x16float(bend), pack4x8unorm(vec4<f32>(sqrt(saturate(look.x * look.x * mix(0.5, 1.0, fadeIn) * handWidth * enlarge * narrow)), look.yz,
            f32(kind | select(0u, 16u, stroke)) / 255.0)),
            pack4x8unorm(vec4<f32>(mix(near.rgb, farC.rgb, farness), near.a)),
            pack4x8unorm(vec4<f32>(land, place.z, farC.a)));
        // The field about the blade as the ground past the blades lights it (terrainPass.wgsl.js): what the blade is
        // mixed toward as it covers less than it is drawn (shadeBlade). Once per blade here: it changes little over one.
        let groundN = normalize(tilt.x * frame.east.xyz + tilt.y * frame.north.xyz + sqrt(max(1.0 - dot(tilt, tilt), 0.0)) * frame.up.xyz);
        let bg = fieldLight(rel, distance, groundN, farC, land);
        chosen.out2 = vec4<u32>(pack2x16float(bg.rg), pack2x16float(vec2<f32>(bg.b, 0.0)), 0u, 0u);
    }
    return chosen;
}
// The chosen blades, by band: a workgroup's count per band is added once (bandBase), each blade written at its place.
var<workgroup> bandCount: array<atomic<u32>, 3>;
var<workgroup> bandBase: array<u32, 3>;
fn writeChosen(chosen: Chosen, local: u32) {
    if (chosen.band < 3u) {
        var cap = BAND2;
        var start = BAND0 + BAND1;
        if (chosen.band == 0u) { cap = BAND0; start = 0u; } else if (chosen.band == 1u) { cap = BAND1; start = BAND0; }
        let at = bandBase[chosen.band] + local;
        if (at < cap) {
            drawn[(start + at) * 3u] = chosen.out0;
            drawn[(start + at) * 3u + 1u] = chosen.out1;
            drawn[(start + at) * 3u + 2u] = chosen.out2;
        }
    }
}

// Last frame's blades whose patch is kept alike, into this frame's half (with the patch's slot of this frame). Each is
// chosen for drawing here, while it is in hand: the select then reads only the blades just made.
var<workgroup> groupCount: atomic<u32>;
var<workgroup> groupBase: u32;
@compute @workgroup_size(256)
fn copyMain(@builtin(global_invocation_id) id: vec3<u32>, @builtin(local_invocation_index) thread: u32) {
    if (thread == 0u) { atomicStore(&groupCount, 0u); }
    if (thread < 3u) { atomicStore(&bandCount[thread], 0u); }
    workgroupBarrier();
    let previous = min(atomicLoad(&control[CTRL_PERSIST + 1u - frame.cache.x]), STORE_CAP);
    var r0 = vec4<u32>(0u);
    var r1 = vec4<u32>(0u);
    var slot = 0u;
    var local = 0xFFFFFFFFu;
    var chosen = Chosen(3u, vec4<u32>(0u), vec4<u32>(0u), vec4<u32>(0u));
    var drawnAt = 0u;
    if (id.x < previous) {
        let source = ((1u - frame.cache.x) * STORE_CAP + id.x) * 2u;
        r0 = store[source];
        let now = atomicLoad(&control[CTRL_REMAP + (r0.y >> 16u)]);
        if (now != 0u) {
            slot = now - 1u;
            local = atomicAdd(&groupCount, 1u);
            r1 = store[source + 1u];
            // Of a patch out of view: kept, not drawn (patchesMain).
            if (patches[slot * 4u + 2u].w != 0u) { chosen = chooseBlade(r0, r1, slot); }
            if (chosen.band < 3u) { drawnAt = atomicAdd(&bandCount[chosen.band], 1u); }
        }
    }
    workgroupBarrier();
    if (thread == 0u) {
        groupBase = atomicAdd(&control[CTRL_STORE], atomicLoad(&groupCount));
        atomicAdd(&control[CTRL_COPIED], atomicLoad(&groupCount));
    }
    if (thread < 3u) { bandBase[thread] = atomicAdd(&control[1u + thread], atomicLoad(&bandCount[thread])); }
    workgroupBarrier();
    let at = groupBase + local;
    if (local != 0xFFFFFFFFu) {
        if (at < STORE_CAP) {
            let to = (frame.cache.x * STORE_CAP + at) * 2u;
            store[to] = vec4<u32>(r0.x, (r0.y & 0xFFFFu) | (slot << 16u), r0.zw);
            store[to + 1u] = r1;
        } else {
            incomplete(slot);
        }
    }
    writeChosen(chosen, drawnAt);
}

@compute @workgroup_size(1)
fn selectDispatchMain() {
    let first = min(atomicLoad(&control[CTRL_COPIED]), STORE_CAP);
    args[6] = (min(atomicLoad(&control[CTRL_STORE]), STORE_CAP) - first + 255u) / 256u;
    args[7] = 1u;
    args[8] = 1u;
}

// The blades just made (generateMain), after those copied: chosen as copyMain chooses the rest.
@compute @workgroup_size(256)
fn selectMain(@builtin(global_invocation_id) id: vec3<u32>, @builtin(local_invocation_index) thread: u32) {
    if (thread < 3u) { atomicStore(&bandCount[thread], 0u); }
    workgroupBarrier();
    let first = min(atomicLoad(&control[CTRL_COPIED]), STORE_CAP);
    let count = min(atomicLoad(&control[CTRL_STORE]), STORE_CAP);
    let i = first + id.x;
    var chosen = Chosen(3u, vec4<u32>(0u), vec4<u32>(0u), vec4<u32>(0u));
    var local = 0u;
    if (i < count) {
        let index = frame.cache.x * STORE_CAP + i;
        let r0 = store[index * 2u];
        let owner = r0.y >> 16u;
        if (patches[owner * 4u + 2u].w != 0u) { chosen = chooseBlade(r0, store[index * 2u + 1u], owner); }
        if (chosen.band < 3u) { local = atomicAdd(&bandCount[chosen.band], 1u); }
    }
    workgroupBarrier();
    if (thread < 3u) { bandBase[thread] = atomicAdd(&control[1u + thread], atomicLoad(&bandCount[thread])); }
    workgroupBarrier();
    writeChosen(chosen, local);
}

// Blades per square metre at a distance d, seen at the sine s of the sight line's elevation over the level, for grass
// 35 cm tall. The ground hides behind a sight line's run through the canopy, which grows as it slants: as many as
// hide it at that slant (s / FULL_SLANT; from standing height, 1.8 / d: 1 / d). Past frame.dist.w blades are widened
// to a pixel, which also grows with d: 1 / d^2. Either way the same share of each pixel is grass.
// From higher up the sight line falls steeply and needs more of them (from a follow camera 6 m up, blades thinned for
// standing height left the ground showing between), only where they are resolved: fading from 0.75 to 1.5 times
// frame.dist.w. Past it they are a pixel's colour mixed with the field's, and the ground's portrait of the field is
// that already. At most 3.5 times standing height's (6 m up): higher, their count grows with the area seen steeply.
fn densityAt(d: f32, s: f32) -> f32 {
    let x = max(d, 0.01);
    let steep = min(s * ${n(1 / fullSlant)}, 3.5 * frame.dist.z / x) * (1.0 - step3(0.75 * frame.dist.w, 1.5 * frame.dist.w, x));
    return frame.dist.y * min(1.0, max(frame.dist.z / x, steep)) * min(1.0, frame.dist.w / x);
}

// Flower colours (linear): buttercup, hawkweed orange, daisy white, cornflower blue, poppy red; spikes: lupine, pink
// orchid, deep violet.
fn blossomColor(kind: u32, pick: f32, g: Growth) -> vec3<f32> {
    let warmDry = step3(0.5, 0.75, g.temp) * step3(0.55, 0.3, g.wet);
    if (kind == ${KIND.SPIKE}u) {
        if (pick < 0.45) { return vec3<f32>(0.20, 0.085, 0.42); }
        if (pick < 0.8) { return vec3<f32>(0.52, 0.17, 0.30); }
        return vec3<f32>(0.14, 0.06, 0.30);
    }
    if (pick < 0.12 * warmDry) { return vec3<f32>(0.60, 0.04, 0.025); }
    if (pick < 0.40) { return vec3<f32>(0.66, 0.44, 0.015); }
    if (pick < 0.52) { return vec3<f32>(0.72, 0.30, 0.02); }
    if (pick < 0.84) { return vec3<f32>(0.70, 0.70, 0.64); }
    return vec3<f32>(0.09, 0.16, 0.60);
}

// A blade as the cache keeps it (selectMain, vsMain read it): its root as an offset from its patch's corner and the
// patch's slot of this frame; its shape; its colour near and far; its share of the lattice (rank) and how many tufts its
// point holds per unit of density (scale); where in the patch it stands (for the gusts), its comb, its sway; flags.
// A blade as the cache keeps it, 32 bytes (the copy moves every kept blade each frame, the select reads them):
//   0: offset x, y from the patch's corner (half floats; the corner is at the block's drawn height, so they stay metres)
//   1: offset z (half), the patch's slot (16 bits)
//   2: facing, height, sway rate, sway phase     3: width, lean, crowding, kind | flags << 4
//   4: colour (sqrt), random                      5: far colour (sqrt), how grassy
//   6: rank, scale (half floats)                  7: comb turn, comb amount, clump, v
// Where in its block a blade stands (for the gusts at the corners) follows from the offset (selectMain).
fn writeRecord(index: u32, offset: vec3<f32>, slot: u32, facing: f32, tall: f32, width: f32, lean: f32, crowd: f32, kind: u32,
               albedo: vec3<f32>, seed: f32, far: vec3<f32>, grassy: f32, rank: f32, scale: f32, comb: vec2<f32>,
               rate: f32, phase: f32, clump: f32, v: f32, flags: u32) {
    let at = (frame.cache.x * STORE_CAP + index) * 2u;
    store[at] = vec4<u32>(pack2x16float(offset.xy), (pack2x16float(vec2<f32>(offset.z, 0.0)) & 0xFFFFu) | (slot << 16u),
        // Height as its square root (decoded in chooseBlade): leaves of 2 cm and blades of 1.5 m both keep their size.
        pack4x8unorm(vec4<f32>(fract(facing / 6.2831853), sqrt(saturate(tall / MAX_H)), rate, phase)),
        // Width as its square root too: blades of 2 mm and leaves of 30 cm both keep their size.
        pack4x8unorm(vec4<f32>(sqrt(saturate(width / MAX_W)), lean, crowd, f32(kind | (flags << 4u)) / 255.0)));
    store[at + 1u] = vec4<u32>(pack4x8unorm(vec4<f32>(sqrt(saturate(albedo / 0.8)), seed)),
        pack4x8unorm(vec4<f32>(sqrt(saturate(far / 0.8)), grassy)), pack2x16float(vec2<f32>(rank, scale)),
        pack4x8unorm(vec4<f32>(comb, clump, saturate(v))));
}
${ecology ? FLOOR_TWIG_WGSL : ''}

// A patch's corners: the ground's rules, the height, and the noises that change over metres, worked out once per patch
// for its tufts to take between (about 7 in 8 lattice points that pass the first test are no tuft in the end).
struct Corner { grow: Growth, height: f32, n0: vec4<f32>, n1: vec4<f32>, n2: vec4<f32>, eco: vec4<f32> };
var<workgroup> corners: array<Corner, 4>;
// The stand at the block's middle (categorical: not between corners), and its floor plants' most weight.
var<workgroup> blockStand: u32;
// The pool layer serving the block (ecologyLayerAtPatch: its layer, the shift from patches to its tile; layer -1 when
// none), and whether any of its ground lies under a mire's water (then each tuft asks the field, ecologyTexelsAt).
var<workgroup> blockEcoAt: vec2<i32>;
var<workgroup> blockPools: u32;
// Whether the block straddles a boundary between stands (then each tuft takes its own, ecologyStandChoice, so the
// boundary is the terrain's curve and not the block's square), and the most floor any of its stands holds (the bound).
var<workgroup> blockMixed: u32;
var<workgroup> blockFloorMost: f32;
var<workgroup> blockFloor: f32;
// The block's stand's open cover class + 1, or 0 for a stand of trees (floorOpenClass).
var<workgroup> blockOpen: u32;
fn mixGrowth(a: Growth, b: Growth, t: f32) -> Growth {
    return Growth(mix(a.grass, b.grass, t), mix(a.dry, b.dry, t), mix(a.forest, b.forest, t), mix(a.tundra, b.tundra, t),
        mix(a.marsh, b.marsh, t), mix(a.sparse, b.sparse, t), mix(a.sand, b.sand, t), mix(a.mire, b.mire, t), mix(a.lush, b.lush, t),
        mix(a.lively, b.lively, t),
        mix(a.tall, b.tall, t), mix(a.temp, b.temp, t), mix(a.wet, b.wet, t), mix(a.slope, b.slope, t), mix(a.dryness, b.dryness, t),
        mix(a.tone, b.tone, t));
}
fn between(a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, e: vec4<f32>, f: vec2<f32>) -> vec4<f32> { return mix(mix(a, b, f.x), mix(c, e, f.x), f.y); }
// The kinds' weights where the ground is so (grass, dry, woodland, tundra, reed).
fn kindWeights(g: Growth) -> array<f32, 5> {
    return array<f32, 5>(g.grass + 0.12 * g.sparse, 0.85 * g.dry, 0.3 * g.forest, 0.55 * g.tundra, 0.9 * g.marsh);
}
// At a corner: the kinds' total weight, the fewest blades a tuft of a kind growing there has, how much they gather in
// clumps (tuftsBound).
fn tuftTerms(g: Growth) -> vec3<f32> {
    let w = kindWeights(g);
    var fewest = 99.0;
    if (w[0] > 0.0) { fewest = min(fewest, 4.0); }   // meadow (its rosettes)
    if (w[1] > 0.0) { fewest = min(fewest, 12.0); }
    if (w[2] > 0.0) { fewest = min(fewest, 2.5); }
    if (w[3] > 0.0) { fewest = min(fewest, 8.0); }
    if (w[4] > 0.0) { fewest = min(fewest, 5.0); }
    let total = w[0] + w[1] + w[2] + w[3] + w[4];
    return vec3<f32>(total, fewest, max(1.0 - total, select(0.0, 0.8, w[1] > 0.0 || w[3] > 0.0)));
}
// Most tufts a lattice point of the patch can hold, over density: every corner's largest weight over the fewest blades,
// the tallest share for short grass (1.6), the densest clumps. What lies between corners lies between their values.
fn tuftsBound() -> f32 {
    let a = tuftTerms(corners[0].grow);
    let b = tuftTerms(corners[1].grow);
    let c = tuftTerms(corners[2].grow);
    let e = tuftTerms(corners[3].grow);
    let most = max(max(a, b), max(c, e));
    let fewest = min(min(a.y, b.y), min(c.y, e.y));
    return most.x * 1.6 * (1.0 + 0.9 * saturate(most.z)) / fewest;
}

// A patch's tufts, made anew: every tuft the patch can need while it stays in its distance step (the rest of the blades
// are chosen as drawn: selectMain), as offsets from the patch's corner.
@compute @workgroup_size(64)
fn generateMain(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) thread: u32) {
    let at = atomicLoad(&control[CTRL_GENLIST + group.y]);
    let split = atomicLoad(&control[CTRL_SPLIT]);
    let head = patches[at * 4u];
    let more = patches[at * 4u + 1u];
    let origin = bitcast<vec3<f32>>(patches[at * 4u + 2u].xyz);
    let d = vec2<i32>(i32(head.x & 0xFFFFu) - 32768, i32(head.x >> 16u) - 32768);
    let slot = head.y & 15u;
    let shift = (head.y >> 4u) & 15u;
    let ancestor = (head.y >> 8u) & 15u;
    let lod = (head.y >> 12u) & 15u;
    // Patches in this block along each side (1, 2 or 4: patchesMain).
    let span = (head.y >> 16u) & 7u;
    let sf = f32(span);
    let layer = i32(head.z & 4095u);
    let beds = head.z >= 4096u;
    let nearest = bitcast<f32>(head.w);
    let cellArea = bitcast<f32>(more.x);
    let land = unpack2x16unorm(more.y);
    let F = ground.faces[slot];
    let face = u32(F.anchor.z);
    let P = vec2<u32>(F.anchor.xy + d);
    // The drawn tile's part of its geometry's layer (an ancestor's quarter, sixteenth...).
    let part = vec2<f32>((P >> vec2<u32>(shift)) & vec2<u32>((1u << ancestor) - 1u)) / f32(1u << ancestor);
    let partScale = 1.0 / f32(1u << ancestor);
    let metres = frame.north.w / f32(1u << (ground.tables.y + PATCH_LEVELS));
    if (thread < 4u) {
        let cf = vec2<f32>(f32(thread & 1u), f32(thread >> 1u)) * sf;
        let localC = part + groundInTile(P, shift, cf) * partScale;
        let hC = groundHeightAt(layer, localC);
        let qC = (vec2<f32>(P) + cf) * metres;
        corners[thread] = Corner(${skip.growth ? 'Growth(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.5, 0.5, 0.3, 0.55, 0.5, 0.05, 0.0, vec3<f32>(1.0))' : 'growthAt(layer, localC, qC, hC)'}, hC,
            // (Hue, straw and shade patches by the field's noise, as the ground's: grassField.wgsl.js.)
            vec4<f32>(vnoise(qC / 8.5, 51u), fieldNoise(qC / 4.2 + 7.3, 53u), fieldNoise(qC / 6.1 + 3.1, 57u), vnoise(qC / 11.0 + 5.7, 61u)),
            vec4<f32>(vnoise(qC / 7.0, 23u), vnoise(qC / 2.3, 29u), vnoise(qC / 4.5, 59u), fieldNoise(qC / 3.2, 63u)),
            // (z, w unused: the gusts are the shared wind's, at the patch's corners.)
            vec4<f32>(vnoise(qC / 19.0, 31u), vnoise(qC / 13.0, 37u), 0.0, 0.0),
            // Under a forest (the ecology field, realized): its cover, and the sun's share through it at noon (a place's
            // light for what grows, not the hour's).
            ${ecology ? `vec4<f32>(0.0)); {
            let e = ecologyAtPatch(face, P + vec2<u32>(cf), vec2<f32>(0.0));
            corners[thread].eco = vec4<f32>(e.cover, canopyTransmission(e, 1.0), 0.0, 0.0);
        }
        if (thread == 0u) {
            let e = ecologyAtPatch(face, P, vec2<f32>(0.5 * sf));
            // The block's stand as the terrain draws the ground under it (ecologyStandChoice at its middle, the realized
            // stands): a stand of trees where its canopy covers; an open community wherever it is realized.
            let worldC = normalize(frame.camera.xyz + groundPlace(F, vec2<f32>(d) + 0.5 * sf, 0.0).rel) * frame.up.w;
            let texC = ecologyTexelsAtPatch(face, P, vec2<f32>(0.5 * sf), worldC, false);
            blockStand = select(0u, ecologyStandChoice(texC, worldC, 0.0), e.status != ECO_UNKNOWN);
            blockEcoAt = ecologyLayerAtPatch(face, P);
            // Pools anywhere in it: the field's pool share at its middle and corners (the block is far smaller than a
            // texel, so what lies between lies between these).
            // ... and whether stands meet in it: any other stand among the texels about its middle and corners.
            var pools = texC.pool;
            var mixed = any(texC.stand != vec4<u32>(texC.stand.x));
            var floorMostHere = 0.0;
            for (var k = 0u; k < 4u; k++) {
                let fk = vec2<f32>(f32(k & 1u), f32(k >> 1u)) * sf;
                let wk = normalize(frame.camera.xyz + groundPlace(F, vec2<f32>(d) + fk, 0.0).rel) * frame.up.w;
                let tk = ecologyTexelsAtPatch(face, P, fk, wk, false);
                pools = max(pools, tk.pool);
                mixed = mixed || any(tk.stand != vec4<u32>(texC.stand.x));
                for (var m = 0; m < 4; m++) { floorMostHere = max(floorMostHere, floorMost(tk.stand[m])); }
            }
            blockPools = ${MIRE_POOLS ? 'select(0u, 1u, pools > 0.0 && blockEcoAt.x >= 0)' : '0u'};   // (floorLayers.js MIRE_POOLS)
            blockMixed = select(0u, 1u, mixed && blockEcoAt.x >= 0 && e.status != ECO_UNKNOWN);
            blockOpen = floorOpenClass(blockStand);
            if (blockOpen == 0u && e.cover <= 0.0) { blockStand = 0u; }
            blockFloor = select(0.0, min(floorMost(blockStand), ${n(FLOOR_MOST)}), blockStand != 0u);
            blockFloorMost = select(blockFloor, min(floorMostHere, ${n(FLOOR_MOST)}), blockMixed != 0u);
        }` : `vec4<f32>(0.0, 1.0, 0.0, 0.0));
        if (thread == 0u) { blockStand = 0u; blockFloor = 0.0; blockOpen = 0u; blockPools = 0u; blockMixed = 0u; blockFloorMost = 0.0; blockEcoAt = vec2<i32>(-1, 0); }`}
    }
    workgroupBarrier();
    // Most tufts a lattice point can hold here, over density: the first test, before anything is read for a point.
    // (Under a forest the stand's floor plants too, as much as the canopy covers: the fewest parts a plant has, 2.5.)
    let coverMost = max(max(corners[0].eco.x, corners[1].eco.x), max(corners[2].eco.x, corners[3].eco.x));
    let bound = max(tuftsBound(), ${ecology ? 'select(floorPresence(coverMost), 1.0, blockOpen != 0u || blockMixed != 0u)' : '0.0'} * blockFloorMost * 1.6 * 1.9 / 2.5);
    // The camera's height over the patch its tufts are made for (the top of a step over it: patchesMain), from the
    // middle of its corners; and the most the ground falls below that across it.
    let madeStep = (more.z >> 8u) & 31u;
    let aboveMost = select(0.0, 0.4 * pow(1.2, f32(madeStep)), madeStep != 0u);
    let middleH = 0.25 * (corners[0].height + corners[1].height + corners[2].height + corners[3].height);
    let lowest = min(min(corners[0].height, corners[1].height), min(corners[2].height, corners[3].height));
    // For the nearest the patch can come while in its distance step (15 %; near the camera, density does not change).
    let nearMost = max(nearest / 1.15, 0.01);
    let keepMost = densityAt(nearMost, select(0.0, saturate((aboveMost + middleH - lowest) / nearMost), madeStep != 0u))
        * cellArea * bound;
    let up = frame.up.xyz;
    let east = frame.east.xyz;
    let north = frame.north.xyz;
    let time = frame.sunDir.w;
    // The face's x and y in the level frame (east, north): tufts' turns and the clumps' ways are face-fixed.
    let fx3 = normalize(F.du.xyz - up * dot(F.du.xyz, up));
    let faceX = vec2<f32>(dot(fx3, east), dot(fx3, north));
    let faceY = vec2<f32>(-faceX.y, faceX.x);
    // Visit only the points of the coarsest set that holds every rank kept here.
    var level = 0u;
    for (var k = 1u; k <= 4u; k++) { if (keepMost <= exp2(-2.0 * f32(k))) { level = k; } }
    let stride = 1u << level;
    let points = CELLS * span / stride;
    for (var k = thread + group.x * 64u; k < points * points; k += 64u * split) {
        let c = vec2<u32>(k % points, k / points) * stride;
        let g = P * CELLS + c;
        let h0 = hash3(g.x, g.y, face);
        let own = latticeLevel(g);
        let rank = latticeRank(own, u01(h0));
        if (rank >= keepMost${skip.tuft ? ' || true' : ''}) { continue; }
        let h1 = pcg(h0);
        let h2 = pcg(h1);
        // A point of a coarser set lies anywhere in its own block, so that the set does not stand in rows.
        let f = (vec2<f32>(c) + vec2<f32>(u01(h1), u01(h2)) * f32(1u << own)) / f32(CELLS);
        let drawn = groundInTile(P, shift, f);
        let local = part + drawn * partScale;
        // The distance from the corners' heights decides; the drawn height only places what is kept.
        let fc = f / sf;
        let hApprox = mix(mix(corners[0].height, corners[1].height, fc.x), mix(corners[2].height, corners[3].height, fc.x), fc.y);
        let distance = length(groundPlace(F, vec2<f32>(d) + f, hApprox - 0.03).rel);
        // While the patch stays in its step a tuft comes at most 15 % nearer (its distance falls no faster than the
        // patch's); by the camera's feet, where patches share the first step, density is the same within 2 m.
        let reachD = select(distance / 1.15, min(distance / 1.15, 2.0), nearest < 2.0);
        // Seen from the highest the camera is while the tufts are kept (densityAt).
        let elevationMost = select(0.0, saturate((aboveMost + middleH - hApprox) / max(reachD, 0.01)), madeStep != 0u);
        if (reachD > frame.dist.x || rank >= densityAt(reachD, elevationMost) * cellArea * bound) { continue; }
        // Face metres, for the ground's patterns and the wind.
        let q = (vec2<f32>(P) + f) * metres;
        var grow = mixGrowth(mixGrowth(corners[0].grow, corners[1].grow, fc.x), mixGrowth(corners[2].grow, corners[3].grow, fc.x), fc.y);
        let n0 = between(corners[0].n0, corners[1].n0, corners[2].n0, corners[3].n0, fc);
        let n1 = between(corners[0].n1, corners[1].n1, corners[2].n1, corners[3].n1, fc);
        let n2 = between(corners[0].n2, corners[1].n2, corners[2].n2, corners[3].n2, fc);
        // Nothing grows in the beds of rivers and lakes, as the terrain draws them (its 1 - bed): the landscape's kinds
        // nor a stand's floor (the ecology field's texels are coarser than a river; its floor stood in the water).
        var dryLand = 1.0;
        if (beds) {
            let bed = saturate(textureSampleLevel(tileBeds, clampSampler, texelUv(local), layer, 0.0).r);
            dryLand = 1.0 - bed;
            grow.grass *= dryLand; grow.dry *= dryLand; grow.forest *= dryLand; grow.tundra *= dryLand; grow.marsh *= dryLand; grow.sparse *= dryLand;
        }
        var w = kindWeights(grow);
        let openTotal = w[0] + w[1] + w[2] + w[3] + w[4];
        // Under a forest (the ecology field, realized), the stand's own floor plants (ecology.json ground types) in place
        // of the landscape's grass wherever its trees stand (floorPresence), by the light that reaches the floor.
        let ecoHere = between(corners[0].eco, corners[1].eco, corners[2].eco, corners[3].eco, fc);
        // The stand here: the block's, or where stands meet in it, the tuft's own (as the terrain draws the ground).
        var standT = blockStand;
        var openT = blockOpen;
        var floorT = blockFloor;
        ${ecology ? `if (blockMixed != 0u) {
            let worldS = normalize(frame.camera.xyz + groundPlace(F, vec2<f32>(d) + f, 0.0).rel) * frame.up.w;
            standT = ecologyStandChoice(ecologyTexelsAt(blockEcoAt.x, groundInTile(P, u32(blockEcoAt.y), f), worldS, false), worldS, 0.0);
            openT = floorOpenClass(standT);
            if (openT == 0u && ecoHere.x <= 0.0) { standT = 0u; }
            floorT = select(0.0, min(floorMost(standT), ${n(FLOOR_MOST)}), standT != 0u);
        }` : ''}
        // (An open community, a heath or a desert's scrub, as much as the landscape holds of its cover class, where it
        // lists any plants: an empty one leaves the landscape's own grass.)
        let floorHere = ${ecology ? `select(floorPresence(select(0.0, ecoHere.x, standT != 0u)),
            floorFrom(openT, floorClassShare(grow, openT)) * select(0.0, 1.0, floorT > 0.0), openT != 0u) * dryLand` : '0.0'};
        let h3v = pcg(h2);
        // Which floor plant: by noise a few metres across, so each grows in patches as clonal plants do (a carpet of
        // anemones, a stand of bracken), mixed a little at their edges.
        ${ecology ? `let floorU = fract(1.7 * n1.y + 1.3 * n0.x + 0.9 * n0.w + 0.12 * u01(pcg(h3v + 101u)));
        let floorChoice = floorPick(standT, ecoHere.y, floorU);` : 'let floorChoice = vec2<f32>(0.0);'}
        // The community's weights are shares: however many kinds it lists, the floor grows about as densely (FLOOR_MOST).
        let underTotal = floorHere * min(floorChoice.x, ${n(FLOOR_MOST)});
        // The landscape's own grass gives way to the stand's floor (a spruce stand's holds next to none of it).
        let openShare = 1.0 - floorHere;
        let total = openTotal * openShare + underTotal;
        if (total < 0.02) { continue; }
        // A floor plant (its FLOOR code), or a kind of the landscape's grass: drawn in proportion to what grows here.
        var floorCode = 0u;
        var pick = u01(h3v) * total;
        var kind = 4u;
        if (pick >= openTotal * openShare) {
            floorCode = u32(floorChoice.y + 0.5);
            kind = 2u;
            // (Grasses of a community grow as the landscape's kinds: reeds, sedges as tundra grass, dune grass as dry.)
            if (floorCode == ${FLOOR.UNDERSTORY}u) { kind = 0u; }
            // Woodland grass (wavy and tufted hair-grass) grows as the meadow's blades, in tussocks.
            if (floorCode == ${FLOOR.FOREST_GRASS}u) { kind = 0u; }
            if (floorCode == ${FLOOR.REED}u) { kind = 4u; }
            if (floorCode == ${FLOOR.SEDGE}u) { kind = 3u; }
            if (floorCode == ${FLOOR.DUNE_GRASS}u) { kind = 1u; }
        } else {
            pick /= max(openShare, 1.0e-4);
            for (var i = 0u; i < 4u; i++) { if (pick < w[i]) { kind = i; break; } pick -= w[i]; }
        }

        // Clumps (Voronoi, about 0.6 m): height, facing and colour shared, blades drawn toward the middle.
        let cq = q * ${skip.clump ? '0.0' : '1.7'};
        let ci = vec2<i32>(floor(cq));
        var best = 9.0;
        var centre = vec2<f32>(0.0);
        var clumpHash = 0u;
        for (var y = -1; y <= 1; y++) {
            for (var x = -1; x <= 1; x++) {
                let cell = vec2<u32>(ci + vec2<i32>(x, y) + vec2<i32>(1 << 22));
                let ch = hash3(cell.x, cell.y, face + 17u);
                let o = vec2<f32>(ci + vec2<i32>(x, y)) + vec2<f32>(u01(ch), u01(pcg(ch)));
                let dd = dot(o - cq, o - cq);
                if (dd < best) { best = dd; centre = o; clumpHash = ch; }
            }
        }
        let clump = u01(pcg(clumpHash + 3u));
        let clumpTurn = u01(pcg(clumpHash + 5u)) * 6.2831853;
        let apart = (cq - centre) / 1.7;
        let outward = length(apart);
        let crowd = saturate(1.0 - outward * 2.6);

        let h4 = pcg(h3v);
        let h5 = pcg(h4);
        let r = u01(h4);
        let r2 = u01(h5);
        let r3 = u01(pcg(h5));
        // Tuft: height (m), blades, spread (m), how far its blades arch out.
        let lushness = saturate(0.55 * grow.lush + 0.65 * grow.wet - 0.15);
        var tall = 0.3;
        var perTuft = 4.0;
        var spread = 0.03;
        var arch = 0.4;
        var width = 0.012;
        switch (kind) {
            case 0u: { tall = mix(0.24, 0.46, lushness) + 0.4 * grow.tall * (0.4 + 0.6 * lushness); perTuft = 4.5; spread = 0.035; arch = 0.45; width = mix(0.008, 0.015, r3); }
            case 1u: { tall = mix(0.32, 0.66, r3) + 0.3 * grow.tall; perTuft = 12.0; spread = 0.075; arch = 0.85; width = mix(0.005, 0.009, r3); }
            case 2u: { tall = mix(0.12, 0.26, lushness); perTuft = 2.5; spread = 0.03; arch = 0.5; width = mix(0.006, 0.01, r3); }
            case 3u: { tall = mix(0.12, 0.3, r3); perTuft = 8.0; spread = 0.05; arch = 0.75; width = mix(0.004, 0.007, r3); }
            default: { tall = mix(0.75, 1.3, lushness); perTuft = 5.0; spread = 0.04; arch = 0.15; width = mix(0.011, 0.018, r3); }
        }
        // Zones a few metres across within one ground: taller and shorter stands, yellower and deeper greens, more or
        // less straw. About mean-neutral, so the ground's own colour still matches far off.
        let zone = step3(0.3, 0.75, n0.x);
        let hueZone = step3(0.25, 0.75, n0.y);
        let strawZone = step3(0.45, 0.9, n0.z);
        tall *= mix(0.7, 1.12, sqrt(r)) * mix(0.75, 1.25, clump) * mix(0.75, 1.3, zone) * (1.0 - 0.5 * step3(0.15, 0.35, grow.slope));
        // The forest floor's plants built from parts (FLOOR_PLANT_WGSL, floorForm): dwarf shrubs (bilberry knee-high in
        // spruce, lingonberry low in pine), ferns and bracken, wood anemone and bramble under broadleaves, aroids and young
        // palms in a rainforest. Broadleaf understory grows as forbs, forest grass as woodland grass. perTuft: about the
        // records a plant makes, against blades a tuft has: the plants a square metre holds follow from it.
        let builtPlant = floorCode >= ${FLOOR.BILBERRY}u && floorCode != ${FLOOR.UNDERSTORY}u && floorCode != ${FLOOR.FOREST_GRASS}u
            && floorCode != ${FLOOR.REED}u && floorCode != ${FLOOR.SEDGE}u && floorCode != ${FLOOR.DUNE_GRASS}u;
        let lushTall = 0.5 * lushness + 0.5 * r3;
        switch (floorCode) {
            case ${FLOOR.BILBERRY}u: { tall = mix(0.16, 0.32, lushTall); perTuft = 18.0; spread = 0.07; }
            case ${FLOOR.LINGONBERRY}u: { tall = mix(0.08, 0.17, r3); perTuft = 36.0; spread = 0.05; }
            case ${FLOOR.FERN}u: { tall = mix(0.4, 0.8, lushTall); perTuft = 560.0; spread = 0.04; }
            case ${FLOOR.BRACKEN}u: { tall = mix(0.7, 1.3, lushTall); perTuft = 600.0; spread = 0.1; }
            case ${FLOOR.ANEMONE}u: { tall = mix(0.1, 0.2, r3); perTuft = 13.0; spread = 0.03; }
            case ${FLOOR.BRAMBLE}u: { tall = mix(0.5, 1.0, lushTall); perTuft = 160.0; spread = 0.1; }
            case ${FLOOR.AROID}u: { tall = mix(0.35, 0.8, lushTall); perTuft = 70.0; spread = 0.06; }
            case ${FLOOR.PALMLET}u: { tall = mix(0.6, 1.4, lushTall); perTuft = 700.0; spread = 0.05; }
            case ${FLOOR.BLUEBELL}u: { tall = mix(0.25, 0.4, r3); perTuft = 8.0; spread = 0.04; }
            case ${FLOOR.IVY}u: { tall = mix(0.15, 0.3, r3); perTuft = 36.0; spread = 0.1; }
            case ${FLOOR.SEEDLING}u: { tall = mix(0.25, 0.6, lushTall); perTuft = 10.0; spread = 0.02; }
            case ${FLOOR.COTTONGRASS}u: { tall = mix(0.3, 0.5, r3); perTuft = 18.0; spread = 0.04; }
            case ${FLOOR.MARIGOLD}u: { tall = mix(0.15, 0.3, r3); perTuft = 14.0; spread = 0.05; }
            case ${FLOOR.CATTAIL}u: { tall = mix(1.2, 2.0, lushTall); perTuft = 10.0; spread = 0.06; }
            case ${FLOOR.SAGEBRUSH}u: { tall = mix(0.4, 1.0, r3); perTuft = 70.0; spread = 0.12; }
            case ${FLOOR.CREOSOTE}u: { tall = mix(0.6, 1.5, r3); perTuft = 60.0; spread = 0.15; }
            case ${FLOOR.AGAVE}u: { tall = mix(0.4, 0.9, r3); perTuft = 12.0; spread = 0.02; }
            case ${FLOOR.DESERT_FLOWER}u: { tall = mix(0.1, 0.3, r3); perTuft = 8.0; spread = 0.03; }
            // Knee-high tussocks of fine blades that arch over, taller where the floor is lush and light.
            case ${FLOOR.FOREST_GRASS}u: {
                tall = mix(0.3, 0.72, lushTall) * mix(0.75, 1.2, clump) * mix(0.85, 1.15, zone); perTuft = 7.0; spread = 0.055;
                arch = 0.6; width = mix(0.004, 0.008, r3);
            }
            default: {}
        }
        // Low broadleaf plants among the grass of a meadow (plantain, clover, young dock): a rosette of a few wide leaves
        // that lie out low. They give the field a lower, darker body of other shapes. On a forest's floor, its understory.
        let forb = (kind == 0u && u01(pcg(h2 + 77u)) < 0.16 * step3(0.25, 0.6, grow.wet) * mix(0.6, 1.4, grow.lively))
            || floorCode == ${FLOOR.UNDERSTORY}u;
        if (forb) { tall = mix(0.08, 0.17, r3); perTuft = 4.0; spread = 0.015; arch = 0.9; width = mix(0.024, 0.04, r3); }
        // Fewer tufts where grass is tall (it hides the ground sooner), more where short.
        let byHeight = clamp(0.35 / max(tall, 0.05), 0.5, 1.6);
        // Bunchgrass and thin grass gather in clumps with gaps between; a meadow stays even; floor plants in patches.
        let gather = select(select(1.0 - total, 0.8, kind == 1u || kind == 3u), 0.6, builtPlant);
        let clumpy = mix(1.0, mix(0.25, 1.9, clump * clump), saturate(gather));
        // Tufts a lattice point holds per blade per square metre: as drawn, times the density at the distance.
        let tuftScale = cellArea * total * byHeight * clumpy / perTuft;
        let tufts = densityAt(reachD, elevationMost) * tuftScale;
        if (rank >= tufts) { continue; }
        let height = ${skip.height ? 'groundHeightAt(layer, local)' : 'groundDrawnHeight(layer, ancestor, part, lod, drawn)'};
        let place = groundPlace(F, vec2<f32>(d) + f, height - 0.03);
        ${ecology ? `// A mire's open water (the terrain draws it from the same pools, the field's pool share between its texels:
        // ecologyTexelsAt): nothing grows in it but reeds, cattails and sedges, which wade in at its shallow edges.
        if (blockPools != 0u) {
            let worldT = normalize(frame.camera.xyz + place.rel) * frame.up.w;
            let poolShare = ecologyTexelsAt(blockEcoAt.x, groundInTile(P, u32(blockEcoAt.y), f), worldT, false).pool
                * (1.0 - smoothstep(0.03, 0.1, sqrt(max(grow.slope * (2.0 - grow.slope), 0.0))));
            if (poolShare > 0.0) {
                let pw = floorPool(worldT, poolShare, 0.05);
                let wader = floorCode == ${FLOOR.REED}u || floorCode == ${FLOOR.CATTAIL}u || floorCode == ${FLOOR.SEDGE}u;
                if (pw.x > select(0.3, 0.8, wader)) { continue; }
            }
        }` : ''}
        ${ecology ? FLOOR_PLANT_WGSL : ''}
        // Tufts thin out with distance by their rank: one just kept grows out of the ground, so none pops.
        let count = clamp(u32(ceil(perTuft * mix(0.6, 1.4, r2))), 1u, 12u);

        // Seed heads stand out of tall and dry tufts; flowers in patches a few metres wide, where the meadow is lively.
        // Rusty dock and sorrel in patches a few metres wide.
        // (The open ground's: not a forest floor's understory or grass, which take their kinds' shapes alone.)
        let openGround = select(0.0, 1.0, floorCode == 0u);
        // Woodland grass carries its airy seed heads too (no meadow flowers or dock).
        let seedGround = select(openGround, 1.0, floorCode == ${FLOOR.FOREST_GRASS}u);
        let dockPatch = step3(0.62, 0.85, n0.w) * step3(0.3, 0.6, grow.wet) * select(0.0, 1.0, kind == 0u) * openGround;
        // A tuft is about a 70th of a square metre close by: a plant or two per square metre where dock grows.
        let dock = u01(pcg(h5 + 31u)) < 0.025 * dockPatch;
        let seedChance = (0.12 + 0.5 * grow.tall + 0.3 * zone) * select(0.4, 1.0, kind == 1u || kind == 0u) * step3(0.18, 0.4, tall) * seedGround;
        let seedU = u01(pcg(h5 + 9u));
        let seeds = select(0u, 1u, dock || (seedU < seedChance && step3(frame.dist.x * 0.1, frame.dist.x * 0.35, reachD) < 1.0));
        let seedV = select(seedU / max(seedChance, 1.0e-6), 0.0, dock);
        let flowerPatch = n1.x * 0.65 + n1.y * 0.35;
        let meadow = step3(0.35, 0.75, grow.lively) * step3(0.25, 0.5, grow.wet) * select(0.25, 1.0, kind == 0u) * select(1.0, 0.0, kind >= 3u) * openGround;
        let blossomShare = meadow * step3(0.48, 0.78, flowerPatch);
        // Seed heads stop where they are under a pixel; flowers go on further, fewer and as dots of colour (their heads
        // are widened to a pixel below), thinning out to the blades' end: patches of colour stay in the far meadow.
        let farOut = 1.0 - step3(frame.dist.x * 0.145, frame.dist.x * 0.21, distance);
        let flowerOut = 1.0 - step3(frame.dist.x * 0.15, frame.dist.x * 0.55, reachD);
        let flowerU = u01(pcg(h5 + 13u));
        let blossoms = select(0u, 1u, flowerU < 0.42 * blossomShare && flowerOut > 0.0);
        let flowerV = flowerU / max(0.42 * blossomShare, 1.0e-6);
        let several = count + seeds + blossoms;
        // Its blades while it can come nearer than where they give way to its stroke; its stroke while it can be past
        // where that begins (chooseBlade): the farther the camera, the fewer records a tuft keeps.
        let wantBlades = reachD < ${n(STROKE_TO)} * frame.dist.w;
        let wantStroke = distance * 1.2 > ${n(STROKE_FROM)} * frame.dist.w;
        let firstBlade = select(count, 0u, wantBlades);
        let records = several - firstBlade + select(0u, 1u, wantStroke);

        // Wind: gusts carried with it (the same field moves the far meadows), each tuft's sway, and a lasting comb.
        // The gusts' field is fixed to the ground and moved by how far the wind has carried it, summed frame by frame:
        // a wind that turns changes only where the field drifts next. (Taken as the wind's way times the place, a
        // turn of 0.1 rad/s swept it past a blade 150 km from the face's corner at 15 km/s: violent shaking.)
        // Gusts roll on with the wind as broad waves; a tuft sways at its own pace (about 0.5-0.8 Hz, set by its
        // stiffness, not by the wind's speed), less far off where a blade is a pixel and any motion only flickers.
        // The wind's parts that stay (each tuft's pace and phase of sway, the lasting comb); the rest is worked out as
        // drawn, from the gusts at the patch's corners (patchesMain).
        let swayPhase = fract(n1.z + r * 1.2 / 6.2831853);

        // In view? A ball about the tuft.

        let first = atomicAdd(&control[CTRL_STORE], records);
        if (first + records > STORE_CAP) { incomplete(at); continue; }

        // The tuft's colour: the ground's own grass colour (so blades and ground agree), its hue by climate, the
        // fields' broad tone; brighter than the ground's mean, which holds soil and shade.
        let hue = grassHue(grow.temp, grow.wet);
        let shade = mix(0.82, 1.2, clump) * mix(0.92, 1.08, r);
        var base = ${mean('grass')} * hue * grow.tone * 1.5;
        switch (kind) {
            case 1u: { base = ${mean('dryGrass')} * mix(hue, vec3<f32>(1.0), 0.7) * grow.tone * vec3<f32>(2.05, 1.72, 1.05); }
            case 2u: { base = ${mean('grass')} * hue * grow.tone * 1.45; }
            case 3u: { base = mix(vec3<f32>(0.17, 0.15, 0.07), vec3<f32>(0.21, 0.10, 0.05), step3(0.4, 0.95, r)) * mix(0.8, 1.15, clump); }
            case 4u: { base = ${mean('marsh')} * hue * 1.8; }
            default: {}
        }
        if (forb) { base = ${mean('grass')} * hue * vec3<f32>(0.95, 1.12, 1.25) * 1.2; }
        // Muted, as grass is: a little of its own grey.
        base = mix(base, vec3<f32>(dot(base, vec3<f32>(0.2126, 0.7152, 0.0722))), 0.18);
        // Patches a few metres across a little lighter or darker: clumps and their shade, as a meadow is seen from above.
        base *= shade * mix(0.8, 1.16, step3(0.2, 0.8, n1.w));
        // (Half the range it had: seen whole far off, where the field's mean shows them, they stood as camouflage.)
        if (kind == 0u || kind == 2u) { base *= mix(vec3<f32>(1.07, 1.025, 0.89), vec3<f32>(0.93, 0.985, 1.04), hueZone); }
        let straw = mix(${mean('dryGrass')} * vec3<f32>(1.5, 1.35, 1.0), vec3<f32>(0.22, 0.2, 0.15), u01(pcg(h5 + 21u)));
        // Far off, grass takes the colour the ground past the blades has (terrainPass.wgsl.js canopyAlbedo): each blade
        // keeps part of its own difference from its tuft, so the field keeps its grain but not a shade of its own.
        let tint = ${biome ? 'mix(hue, vec3<f32>(1.0), 0.7 * grow.dryness)' : 'vec3<f32>(1.0)'};
        let canopy = mix(${mean('grass')}, ${mean('dryGrass')} * vec3<f32>(1.09, 0.97, 0.69), grow.dryness) * tint * grow.tone * vec3<f32>(1.0, 0.96, 1.07);
        // Toward the end of their reach blades take the colour the ground beyond has (as they take its light: fsMain).
        var grainHere = vec3<f32>(1.0);
        if (kind <= 2u || forb) { grainHere = grainAt(q, place.rel, fx3, cross(up, fx3), distance * frame.ambient.w, distance); }
        var deadShare = select(mix(0.03, 0.075, strawZone), 0.0, forb);
        // The field's own variation, over its mean, as the terrain puts it on the ground (grassField.wgsl.js).
        let fieldHere = mix(0.82, 1.2, clump) / 1.01 * mix(0.8, 1.16, step3(0.2, 0.8, n1.w)) / 0.98
            * mix(vec3<f32>(1.07, 1.025, 0.89), vec3<f32>(0.93, 0.985, 1.04), hueZone) / vec3<f32>(1.0, 1.005, 0.965)
            * (vec3<f32>(1.0) + (mix(0.03, 0.075, strawZone) - 0.0525) * vec3<f32>(2.6, 1.9, 0.4));
        switch (kind) { case 1u: { deadShare = 0.55; } case 3u: { deadShare = 0.3; } case 4u: { deadShare = 0.28; } default: {} }
        // Woodland grass keeps more of last year's straw among its green.
        if (floorCode == ${FLOOR.FOREST_GRASS}u) { deadShare = mix(0.1, 0.2, strawZone); }

        for (var i = firstBlade; i < several; i++) {
            let hb = pcg(h5 + (i + 1u) * 0x9E3779B9u);
            let u1 = u01(hb);
            let u2 = u01(pcg(hb + 1u));
            let u3 = u01(pcg(hb + 2u));
            let u4 = u01(pcg(hb + 3u));
            // Roots in a small disc; the clump draws them a little toward its middle.
            let ring = spread * sqrt(u1);
            let around = u2 * 6.2831853;
            let off = (cos(around) * faceX + sin(around) * faceY) * ring - (apart.x * faceX + apart.y * faceY) * (0.05 * crowd);
            let root = place.rel + off.x * east + off.y * north;
            // Facing: half the clump's way, half out of the tuft (a fan), with a golden-angle spread.
            let outAngle = atan2(off.y, off.x);
            var facing = mix(clumpTurn + f32(i) * GOLDEN, outAngle, 0.5) + (u3 - 0.5) * 0.8;
            // Outer blades of a tuft arch out, inner ones stand; long blades droop under their own weight.
            let outer = sqrt(u1);
            let droop = 0.35 * step3(0.25, 0.8, tall) * select(1.0, 0.3, kind == 4u);
            var lean = saturate(arch * mix(0.25, 1.5, outer) * mix(0.75, 1.25, u4) + droop + 0.2 * (1.0 - crowd));
            // Heights spread wide: most blades make a low body, fewer stand up out of it.
            var bladeTall = tall * mix(0.38, 1.06, u3);
            var bladeWidth = width * mix(0.8, 1.2, u1);
            var bladeKind = select(kind, ${KIND.LEAF}u, forb);
            let dead = u01(pcg(hb + 4u)) < deadShare;
            // Kept only so far off (selectMain): 1 seed heads, 2 flowers; v the share of that distance's chance it needs.
            var rule = 0u;
            var v = 0.0;
            var color = select(base * mix(vec3<f32>(0.93, 1.0, 1.05), vec3<f32>(1.08, 1.0, 0.92), u4), straw, dead);
            // Dead blades are fallen ones: lower, and lying out.
            if (dead) { bladeTall *= 0.75; lean = saturate(lean + 0.3); }
            if (i >= count) {
                if (i == count && seeds == 1u && dock) {
                    // A dock spike, rust red over green.
                    bladeKind = ${KIND.SPIKE}u;
                    bladeTall = max(tall, 0.25) * mix(1.1, 1.6, u3) + 0.1;
                    bladeWidth = mix(0.008, 0.014, u1);
                    lean = 0.05 + 0.15 * u4;
                    color = mix(vec3<f32>(0.13, 0.045, 0.025), vec3<f32>(0.19, 0.075, 0.03), u2) * mix(0.8, 1.1, u1);
                } else if (i == count && seeds == 1u) {
                    bladeKind = ${KIND.SEED}u;
                    rule = 1u;
                    v = seedV;
                    // A seed head over the tuft: pale straw, some flushed pink, some still green.
                    bladeTall = tall * mix(1.15, 1.45, u3) + 0.05;
                    bladeWidth = mix(0.0035, 0.006, u1);
                    lean = 0.12 + 0.3 * u4;
                    let pale = mix(vec3<f32>(0.27, 0.23, 0.15), vec3<f32>(0.26, 0.17, 0.17), step3(0.6, 0.95, u4));
                    color = mix(pale, vec3<f32>(0.30, 0.34, 0.16), step3(0.75, 1.0, u2) * 0.7) * mix(0.8, 1.1, u1);
                } else {
                    bladeKind = select(${KIND.BLOSSOM}u, ${KIND.SPIKE}u, u01(pcg(clumpHash + 41u)) < 0.28 * step3(0.4, 0.7, grow.wet));
                    rule = 2u;
                    v = flowerV;
                    // Among the grass, few above it; spikes stand taller.
                    bladeTall = min(tall * mix(0.45, 1.0, u3) + 0.03, mix(0.4, 0.6, u4));
                    if (bladeKind == ${KIND.SPIKE}u) { bladeTall = max(tall, 0.3) * mix(1.0, 1.4, u3); }
                    bladeWidth = select(mix(0.014, 0.04, u1 * u1), mix(0.014, 0.022, u1), bladeKind == ${KIND.SPIKE}u);
                    lean = 0.05 + 0.15 * u4;
                    // A patch keeps to one or two kinds of flower.
                    color = blossomColor(bladeKind, fract(u01(pcg(clumpHash + 43u)) + 0.25 * step3(0.7, 1.0, u4)), grow);
                }
            }
            // The ground's grass colour where it stands, as the terrain draws it (its grain, and the field's clumps,
            // patches, hue and straw zones: grassField.wgsl.js): what a blade turns to far off, and what any kind is
            // mixed toward as it covers less than a pixel (shadeBlade). A blade keeps a little of its own difference.
            var farColor = canopy * ${n(GRASS_CANOPY.gain)} * grainHere * fieldHere;
            if (bladeKind <= 2u || bladeKind == ${KIND.LEAF}u) {
                let own = clamp(color / max(base, vec3<f32>(0.002)), vec3<f32>(0.4), vec3<f32>(2.5));
                farColor *= mix(vec3<f32>(1.0), own, 0.12);
            }
            writeRecord(first + i - firstBlade, root - origin, at, facing, bladeTall, bladeWidth, lean, crowd, bladeKind, color, u4, farColor,
                step3(0.0, 1.0, total), rank, tuftScale, n2.xy, r2, swayPhase, clump, v, select(0u, 1u, forb) | (rule << 1u));
        }
        if (wantStroke) {
            // The tuft as one stroke (vsMain): as tall as its blades stand on the whole, as wide as they cover from the
            // side together (their widths, their taper, the share turned to the camera, overlapping a little), in their
            // colour with their share of straw; thinned and lit as they are.
            let strokeKind = select(kind, ${KIND.LEAF}u, forb);
            let strokeTall = tall * select(0.75, 0.9, forb);
            let strokeWidth = min(${n(TUFT_FILL)} * f32(count) * width, ${n(TUFT_STROKE_MOST)});
            let strokeColor = mix(base, straw, deadShare);
            let farStroke = canopy * ${n(GRASS_CANOPY.gain)} * grainHere * fieldHere;
            writeRecord(first + records - 1u, place.rel - origin, at, clumpTurn, strokeTall, strokeWidth, saturate(arch * 0.25), crowd,
                strokeKind, strokeColor, r, farStroke, step3(0.0, 1.0, total), rank, tuftScale, n2.xy, r2, swayPhase, clump, 0.0,
                select(0u, 1u, forb) | 8u);
        }
    }
}

@compute @workgroup_size(1)
fn finishMain() {
    let segments = array<u32, 3>(${segments.map(s => `${s}u`).join(', ')});
    let caps = array<u32, 3>(BAND0, BAND1, BAND2);
    let starts = array<u32, 3>(0u, BAND0, BAND0 + BAND1);
    // Indexed draws of ${BLADES_PER_INSTANCE} blades an instance: index count, instances, first index, base vertex, first
    // instance. The last instance's blades past the count are drawn as nothing (a blade of no size).
    for (var b = 0u; b < 3u; b++) {
        let count = min(atomicLoad(&control[1u + b]), caps[b]);
        let instances = (count + ${BLADES_PER_INSTANCE - 1}u) / ${BLADES_PER_INSTANCE}u;
        args[4u + b * 5u] = ${BLADES_PER_INSTANCE}u * 3u * (segments[b] * 2u - 1u);
        args[5u + b * 5u] = instances;
        args[6u + b * 5u] = 0u;
        args[7u + b * 5u] = 0u;
        args[8u + b * 5u] = starts[b] / ${BLADES_PER_INSTANCE}u;
        for (var i = count; i < instances * ${BLADES_PER_INSTANCE}u; i++) {
            drawn[(starts[b] + i) * 3u] = vec4<u32>(0u);
            drawn[(starts[b] + i) * 3u + 1u] = vec4<u32>(0u);
            drawn[(starts[b] + i) * 3u + 2u] = vec4<u32>(0u);
        }
    }
    // This half's blades, for the next frame to carry over.
    atomicStore(&control[CTRL_PERSIST + frame.cache.x], min(atomicLoad(&control[CTRL_STORE]), STORE_CAP));
}
${props && ecology ? buildPropsComputeWGSL({ biome: !!biome }) : ''}
`;
}

/** The blades drawn: vertex and fragment. */
/** skip.shade: for measuring only, a flat colour instead of the blades' light. */
/** segments: strip segments by band (as the scatter's). */
/** perVertex: the light at the vertices, a flat fragment (blades a few pixels wide: the far bands). */
export function buildGrassDrawWGSL({ skip = {}, segments = LOD_SEGMENTS, perVertex = false } = {}) {
    const [b0, b1] = LOD_CAPACITY;
    return /* wgsl */`${FRAME_WGSL}${WAVE_WGSL}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> blades: array<vec4<u32>>;
const MAX_H: f32 = ${n(MAX_HEIGHT)};
const MAX_W: f32 = ${n(MAX_WIDTH)};
fn step3(a: f32, b: f32, x: f32) -> f32 { let t = saturate((x - a) / (b - a)); return t * t * (3.0 - 2.0 * t); }
alias h = f32; alias h2 = vec2<f32>; alias h3 = vec3<f32>;
${GROUND_LIGHT_WGSL}
${GRASS_CANOPY_WGSL}

struct Out {
    @builtin(position) clip: vec4<f32>,
    @location(0) rel: vec3<f32>,
    @location(1) normal: vec3<f32>,
    // Up the blade 0..1; 1 on a flower or seed head; on a flower's head across and up (-1..1), far below on its stem.
    @location(2) along: vec4<f32>,
    // As selectMain packed them: colour (sqrt) and a random; the land's sun and sky, clump, how grassy; width, lean,
    // crowding, kind. Few outputs: every vertex's are stored and read back (2-3 million a frame).
    // w: how much of its drawn strip the blade truly covers.
    @location(3) @interpolate(flat) look: vec4<u32>,
    ${perVertex ? '@location(4) shaded: vec3<f32>,                     // the light worked out at the vertex' : ''}
    // The field's light about the blade (fieldLight, f16): what it is mixed toward as it covers less.
    @location(5) @interpolate(flat) ground: vec2<u32>,
};

// A floor plant's card's width along it (t 0..1), by its outline (floorCardCode): a stalk, then its leaves' spread.
fn floorCardProfile(t: f32, outline: u32) -> f32 {
    let along = saturate((t - 0.12) / 0.86);
    let stalk = smoothstep(0.06, 0.16, t);
    switch (outline) {
        case 0u: { return stalk * pow(sin(3.14159 * (0.22 + 0.74 * along)), 0.8); }   // a fern's: widest a third up
        case 1u: { return stalk * pow(sin(3.14159 * (0.45 + 0.51 * along)), 0.8); }   // bracken's: widest at its foot
        case 3u: { return stalk * pow(sin(3.14159 * (0.30 + 0.66 * along)), 0.8); }   // a palm's
        default: { return pow(sin(3.14159 * clamp(t * 0.9 + 0.05, 0.0, 1.0)), 0.7) * smoothstep(0.0, 0.2, t); }   // a shoot's, a cane's
    }
}

@vertex
fn vsMain(@builtin(vertex_index) corner: u32, @builtin(instance_index) group: u32) -> Out {
    // ${BLADES_PER_INSTANCE} blades an instance (BLADES_PER_INSTANCE): which blade, and which vertex of its strip.
    // Divisions by constants (a band per draw): an integer division by a number the shader only knows as it runs is slow.
    let first = group * ${BLADES_PER_INSTANCE}u;
    var segments = ${segments[2]}u;
    var instance = first + corner / ${2 * segments[2] + 1}u;
    var vertex = corner % ${2 * segments[2] + 1}u;
    if (first < ${b0}u) {
        segments = ${segments[0]}u;
        instance = first + corner / ${2 * segments[0] + 1}u;
        vertex = corner % ${2 * segments[0] + 1}u;
    } else if (first < ${b0 + b1}u) {
        segments = ${segments[1]}u;
        instance = first + corner / ${2 * segments[1] + 1}u;
        vertex = corner % ${2 * segments[1] + 1}u;
    }
    // The blade this frame (selectMain).
    let a = blades[instance * 3u];
    let b = blades[instance * 3u + 1u];
    let groundColour = blades[instance * 3u + 2u].xy;
    let level = min(vertex >> 1u, segments);
    let sideSign = select(-1.0, 1.0, (vertex & 1u) == 1u);
    let root = bitcast<vec3<f32>>(a.xyz);
    let shape = vec2<f32>(f32(a.w & 255u) / 255.0, f32((a.w >> 8u) & 4095u) / 4095.0);
    let groundTilt = vec2<f32>(f32((a.w >> 20u) & 63u), f32(a.w >> 26u)) / 63.0;
    let bend = unpack2x16float(b.x);
    let look = unpack4x8unorm(b.y);
    // A tuft drawn as one stroke past where its blades are under a pixel (chooseBlade: kind + 16).
    let kindFlag = u32(look.w * 255.0 + 0.5);
    let kind = kindFlag & 15u;
    let stroke = (kindFlag & 16u) != 0u;
    let up = frame.up.xyz;
    let east = frame.east.xyz;
    let north = frame.north.xyz;
    let distance = length(root);
    let toEye = -root / max(distance, 0.01);
    let time = frame.sunDir.w;
    let seed = unpack4x8unorm(b.z).a;
    let angle = shape.x * 6.2831853;
    // Out at the edge the blades sink into the ground: no line where they end.
    let edgeFade = smoothstep(frame.dist.x, frame.dist.x * 0.7, distance);
    // Grass a little wider than as made, more so farther off (frame.thick): thin blades showed the field as a lawn.
    // Not the broadleaf plants, flowers and seed heads, which have their own sizes.
    let thick = select(1.0, mix(frame.thick.x, frame.thick.y, step3(frame.thick.z, frame.thick.w, distance)), kind <= 4u);
    let tall = shape.y * MAX_H * edgeFade;
    let fdir = cos(angle) * east + sin(angle) * north;
    // Seen edge-on a blade is a sliver: turn it partly toward the camera (Tsushima).
    var across = cross(up, fdir);
    let level2 = toEye - up * dot(toEye, up);
    let edgeOn = abs(dot(across, normalize(level2 + up * 1.0e-4)));
    across = normalize(across - normalize(level2 + up * 1.0e-4) * (dot(across, normalize(level2 + up * 1.0e-4)) * 0.55 * edgeOn));
    // A tuft's stroke faces the camera: a tuft looks alike from every side.
    if (stroke) { across = normalize(cross(up, normalize(level2 + fdir * 1.0e-3))); }
    let lean = look.y;
    // How much of its widened strip the blade truly covers (1: a pixel or wider). Its own differences are drawn that
    // much, the rest is the field's mean about it, as a pixel that holds a blade and the gaps beside it does (fsMain;
    // a field drawn zoomed in and boxed down, grassRig.js zoomTruth: drawn whole, thin blades carried twice its
    // contrast at 20-90 m, and the line where they gave out was the field's edge).
    let baseOpen = sqrt(max(1.0 - dot(across, toEye) * dot(across, toEye), 0.0));
    let basePixels = look.x * look.x * MAX_W * mix(0.3, 1.0, edgeFade) * thick * 0.8 * max(baseOpen, 0.25) / (max(distance, 0.05) * frame.ambient.w);
    let coverage = saturate(basePixels / max(frame.lod.z, 1.0e-3));
    // Each blade's own flutter on top of its tuft's sway.
    let flutter = 0.012 * frame.wind.w / 0.045 * wave(time, 3.0 + 2.0 * seed, seed * 40.0) * (1.0 - smoothstep(6.0, 25.0, distance));
    // Flower stems and spikes are stiffer than blades.
    let stiff = select(1.0, 0.45, kind >= 5u && kind != ${KIND.LEAF}u && kind != ${KIND.PINNA}u);
    let windV = (bend.x * east + bend.y * north + across * flutter) * stiff;
    // A quadratic curve of about the blade's length (AMD's (2 L0 + L1) / 3): bending lowers the tip.
    var tip = up * (1.0 - 0.55 * lean * lean) + fdir * (lean * 1.05) + windV;
    var ctrl = up * 0.68 + fdir * (lean * 0.22) + windV * 0.25;
    let size = (2.0 * length(tip) + length(ctrl) + length(tip - ctrl)) / 3.0;
    tip /= size;
    ctrl /= size;

    // Rows: blades taper; seed heads and spike flowers are a stem with a head over its top part; a flower's last two
    // rows are its head, turned to the camera.
    // A berry is drawn as a flower's head, on no stem (its height is a few millimetres).
    let flowerDisc = kind == 6u || kind == ${KIND.BERRY}u;
    let spiky = kind == 5u || kind == 7u;
    var t = f32(level) / f32(segments);
    // A flower's stem ends three rows before the strip does (one before in the coarsest band): its head is those rows.
    let stemRows = select(segments - 3u, 1u, segments < 4u);
    if (flowerDisc) { t = f32(min(level, stemRows)) / f32(stemRows); }
    let s = 1.0 - t;
    var p = root + tall * (2.0 * s * t * ctrl + t * t * tip);
    let dp = normalize(2.0 * s * ctrl + 2.0 * t * (tip - ctrl) + up * 1.0e-4);
    var width = look.x * look.x * MAX_W * mix(0.3, 1.0, edgeFade) * thick;
    var side = across;
    var flower = 0.0;
    var headCover = 1.0;
    var petal = vec2<f32>(sideSign, -3.0);
    if (spiky) {
        let headFrom = select(0.7, 0.48, kind == 7u);
        let into = saturate((t - headFrom) / (1.0 - headFrom));
        flower = step(headFrom - 0.01, t);
        width = select(0.0025, width * pow(sin(3.14159 * min(into * 0.92 + 0.08, 1.0)), 0.7), t >= headFrom);
    } else if (flowerDisc) {
        // Stem, then the head about the stem's top: a lower and an upper row as wide as the head, and a point. Its face
        // turns between the camera and the sky, as flowers face up and are seen from the side.
        let facingHead = normalize(toEye + up * 0.7);
        let headUp = normalize(up - facingHead * dot(up, facingHead));
        let headSide = normalize(cross(headUp, facingHead));
        // Under a pixel and a half across, the head is drawn that large both ways and its colour mixed with the
        // field's by its true share (headCover): a dot under a pixel flickered as it fell on pixels or between them.
        let headPixels = width / (max(distance, 0.05) * frame.ambient.w);
        let grown = clamp(1.5 / max(headPixels, 1.0e-4), 1.0, 6.0);
        headCover = 1.0 / (grown * grown);
        let radius = width * 0.5 * grown;
        // The stem ends at the head's lowest point; rows at -0.42 and 0.42 of its radius about the middle, then a point.
        if (level > stemRows || (segments < 4u && level == stemRows)) {
            side = headSide;
            let row = select(level - stemRows, 2u, segments < 4u && level == stemRows);
            let rise = select(select(select(1.0, 0.42, row == 2u), -0.42, row == 1u), 1.0, level == segments);
            p += headUp * (radius * (1.0 + rise));
            width = select(radius * 1.9, 0.0, level == segments);
            petal = vec2<f32>(select(sideSign, 0.0, level == segments), rise);
            flower = 1.0;
        } else {
            width = 0.0025;
            if (level == stemRows) { petal = vec2<f32>(0.0, -1.0); }
        }
    } else if (stroke) {
        // A tuft from the side: narrower at its foot, widest about its middle where the blades arch out, to the tips.
        width *= (0.6 + 0.4 * sin(3.14159 * t)) * (1.0 - t * t * t);
    } else if (kind == ${KIND.CARD}u) {
        width *= floorCardProfile(t, u32(look.z * 255.0 + 0.5) >> 5u);
    } else if (kind == ${KIND.STEM}u) {
        // A woody stem or a fern's stalk: a little narrower to its tip.
        width *= 1.0 - 0.5 * t;
    } else if (kind == ${KIND.LEAF}u || kind == ${KIND.PINNA}u) {
        // A leaf: narrow at its stalk, widest past its middle, to a point.
        width *= pow(sin(3.14159 * clamp(t * 0.92 + 0.06, 0.0, 1.0)), 0.75) * smoothstep(0.0, 0.25, t);
    } else {
        width *= (1.0 - pow(t, 1.6)) * (0.8 + 0.2 * sin(3.14159 * min(t * 1.6, 1.0)));
    }
    // At least so many pixels wide: thinner blades flicker as one moves (fewer, wider blades far off).
    let open = sqrt(max(1.0 - dot(side, toEye) * dot(side, toEye), 0.0));
    let pixels = max(width, 1.0e-4) * max(open, 0.25) / (max(distance, 0.05) * frame.ambient.w);
    // Every strip is drawn at least frame.lod.z pixels wide (fewer, wider far off), stems and seed heads too, and shows
    // its own colour only by the share it truly covers (along.z, shadeBlade): a strip under a pixel, whole where it
    // fell on a pixel's middle and missing where it did not, stood as broken dashes that flickered as the camera moved.
    // A flower's head is grown both ways above.
    var widen = clamp(frame.lod.z / pixels, 1.0, frame.lod.w);
    if (flowerDisc && flower > 0.5) { widen = 1.0; }
    width *= widen;
    let pos = p + side * (0.5 * width * sideSign);
    var normal = normalize(cross(dp, side));
    normal *= select(-1.0, 1.0, dot(normal, toEye) >= 0.0);
    // Rounded across (the edges turn away) and, farther off, toward the sky: a field of blades takes the light more
    // as the ground under it would (velvet far away).
    normal = normalize(normal + side * (0.5 * sideSign));
    // Far off, the canopy's own normal: between up and toward the viewer (velvet). The ground past the blades lights
    // its grass with the same one (terrainPass.wgsl.js), so the two agree where they meet.
    let velvet = normalize(level2 + up);
    normal = normalize(mix(normalize(normal + up * 0.3), normalize(up + 0.5 * (velvet - up)), smoothstep(12.0, 40.0, distance)));
    if (flowerDisc && flower > 0.5) { normal = normalize(toEye + up); }
    var out: Out;
    out.clip = frame.clip * vec4<f32>(pos, 1.0);
    out.rel = pos;
    out.normal = normal;
    // A flower's head shape in zw; for the others, how much of this row the blade truly covers (1 / its widening:
    // a widened tip, bright and thin, is drawn wider than it is and must not light as wide: shadeBlade).
    // A pixel point-sampled shows a part 1-2 pixels wide whole, where the field filtered over the pixel (zoomed in and
    // boxed down: grassRig.js zoomTruth) shows it mixed with what lies beside it: thin pale straw, seed stems and tips
    // stood as bright speckle. Its width in pixels as it truly is, over 1.6, is how much of its own it shows.
    // (A card's: across it, -1 to 1, for its leaves' pattern.)
    out.along = vec4<f32>(select(t, 1.0, flowerDisc && flower > 0.5), flower,
        select(vec2<f32>(saturate(pixels / 1.6), select(0.0, sideSign, kind == ${KIND.CARD}u || kind == ${KIND.LEAF}u || kind == ${KIND.PINNA}u)), petal, flowerDisc));
    out.look = vec4<u32>(b.z, b.w, b.y, pack4x8unorm(vec4<f32>(coverage, groundTilt, headCover)));
    out.ground = groundColour;
    ${perVertex ? 'out.shaded = shadeBlade(out, 1.0);' : ''}
    return out;
}

// A floor plant's card painted with its leaves: pairs of leaflets out from its middle, slanting forward, the floor in
// their shade between them; faded to its mean as they fall under a pixel (blur: leaflets a pixel spans, fsMain).
fn floorCardFill(t: f32, across: f32, crowd: f32, alongBlur: f32) -> f32 {
    let pairs = f32(max(u32(crowd * 255.0 + 0.5) & 31u, 1u));
    let blur = alongBlur * pairs;
    let u = abs(across);
    let leaflet = 1.0 - smoothstep(0.26, 0.42, abs(fract(t * pairs - u * 0.7) - 0.5));
    let rachis = 1.0 - smoothstep(0.05, 0.12, u);
    let fill = max(leaflet * (1.0 - smoothstep(0.75, 1.0, u)), rachis);
    return mix(0.3, 1.0, mix(fill, 0.58, smoothstep(0.35, 0.9, blur)));
}

// A leaf's veins: a paler midrib and side veins slanting out to its edge, faded as they fall under a pixel.
fn leafVeins(t: f32, across: f32, alongBlur: f32) -> f32 {
    let u = abs(across);
    let midrib = 1.0 - smoothstep(0.03, 0.09, u);
    let side = (1.0 - smoothstep(0.1, 0.22, abs(fract(t * 7.0 - u * 1.3) - 0.5))) * (1.0 - midrib) * (1.0 - u);
    return mix(1.0 + 0.22 * midrib + 0.1 * side, 1.04, smoothstep(0.3, 0.9, alongBlur * 7.0));
}

// A blade's light at a point of it (per pixel near; per vertex in the far bands: perVertex). alongBlur: how much of its
// length a pixel spans (its painted leaflets, lobes and veins fade by it).
fn shadeBlade(in: Out, alongBlur: f32) -> vec3<f32> {
    let c4 = unpack4x8unorm(in.look.x);
    let inAlbedo = vec4<f32>(c4.rgb * c4.rgb * 0.8, c4.a);
    let inLight = unpack4x8unorm(in.look.y);
    let inLook = unpack4x8unorm(in.look.z);
    ${skip.shade ? 'return inAlbedo.rgb * 2.0;' : ''}
    let distance = length(in.rel);
    let V = -in.rel / max(distance, 0.001);
    var N = normalize(in.normal);
    if (dot(N, V) < 0.0) { N = -N; }
    let L = frame.sunDir.xyz;
    let up = frame.up.xyz;
    let t = in.along.x;
    let kind = u32(inLook.w * 255.0 + 0.5) & 15u;
    let stroke = (u32(inLook.w * 255.0 + 0.5) & 16u) != 0u;
    let crowd = inLook.z;
    let petalAt = in.along.zw;
    // A flower's head: its colour only there, a centre, the petals' edges a little darker.
    let headIn = select(in.along.y, smoothstep(-1.08, -0.92, petalAt.y), kind == 6u || kind == ${KIND.BERRY}u);
    let flower = headIn;
    // Far off a blade is a pixel: its own differences only flicker. Toward the mean with distance; the height ramp
    // fades to its mean too (every fake fades far, Black Ops 4).
    let calm = select(step3(35.0, 110.0, distance), 0.0, frame.cache.w != 0u);
    // Stems of flowers and seed heads are green.
    var headColor = inAlbedo.rgb;
    if (kind == 6u) {
        let r = length(petalAt);
        let white = min(min(headColor.r, headColor.g), headColor.b) > 0.4;
        // (The whitest, cotton grass's (floor form fruitC), is a tuft of cotton: no eye, brightest at its heart.)
        let cotton = min(min(headColor.r, headColor.g), headColor.b) > 0.66;
        let centre = select(select(headColor * 0.45, vec3<f32>(0.55, 0.36, 0.03), white), headColor * 1.06, cotton);
        headColor = select(mix(centre, headColor, smoothstep(0.24, 0.34, r)) * mix(1.0, 0.78, smoothstep(0.65, 1.0, r)),
            headColor * mix(1.06, 0.8, smoothstep(0.2, 1.0, r)), cotton);
    }
    // Stems of flowers and seed heads as green as the grass about them: dark, they stood as sticks.
    // (Stems and berries of the forest floor keep their own colour.)
    var albedo = select(inAlbedo.rgb, mix(vec3<f32>(0.10, 0.15, 0.045), headColor, flower), kind >= 5u && kind <= 7u);
    let blade = kind < 5u || kind == ${KIND.LEAF}u || kind == ${KIND.CARD}u || kind == ${KIND.PINNA}u;
    if (kind == ${KIND.CARD}u || kind == ${KIND.PINNA}u) { albedo *= floorCardFill(t, in.along.w, crowd, alongBlur); }
    if (kind == ${KIND.LEAF}u || kind == ${KIND.PINNA}u) { albedo *= leafVeins(t, in.along.w, alongBlur); }
    // (A card's crowd holds its pattern: in the canopy's shade it is a floor plant's, as its leaves are.)
    let crowded = select(crowd, 0.5, kind == ${KIND.CARD}u || kind == ${KIND.PINNA}u);
    // Darker low in the blade, lighter toward the tip; dry grass bleaches at the tips. The ramp is the canopy's own
    // occlusion: the main reason a field looks deep.
    // Seen from above, a blade's low part lies within the canopy the ground under it already shows (terrainPass.wgsl.js
    // grassCanopy): it takes the canopy's light there rather than its own deep shade, or it stands as a dark stick.
    let fromAbove = step3(0.15, 0.6, dot(V, up));
    let ramp = mix(mix(0.16 + 0.12 * (1.0 - crowded), 1.0, pow(saturate(t), 1.15)), mix(0.62, 1.0, saturate(t)), fromAbove);
    let tipTint = select(vec3<f32>(1.12, 1.07, 0.88), vec3<f32>(1.25, 1.18, 1.08), kind == 1u);
    if (blade) { albedo *= mix(vec3<f32>(1.0), tipTint, step3(0.55, 1.0, t)); }
    albedo = mix(albedo, inAlbedo.rgb * 0.95, 0.45 * calm * select(0.0, 1.0, blade));
    // The hotspot: with the sun behind the viewer, the shadows in the canopy lie behind the blades that cast them.
    let toward = saturate(dot(V, L));
    let hotspot = toward * toward * toward;
    // Far off a blade keeps a little of its ramp: dark roots between tufts are what make a distant field read as grass.
    let occlusion = mix(mix(ramp, 1.0, 0.35 * hotspot), mix(0.66 + 0.12 * hotspot, ramp, 0.3), 0.7 * calm);

    let sunUp = dot(up, L);
    let day = frame.light.w;
    let NdotL = dot(N, L);
    // The sun reaches low parts of the canopy less, the more so the lower it stands.
    let depth = 1.0 - t;
    let canopy = exp(-depth * (1.0 + 1.8 * crowded) * frame.bounce.w * inLight.w);
    let sunSeen = inLight.x * mix(mix(mix(0.2, 1.0, canopy), 1.0, 0.75 * hotspot), 0.92, calm);
    let diffuse = max(NdotL, 0.0);
    // Light through the blade from behind, strongest looking toward the sun: without it grass is far too dark.
    let back = max(-NdotL, 0.0);
    let away = saturate(-dot(V, L));
    let away2 = away * away;
    let glow = away2 * away2 * away;
    let thin = select(0.6, 0.42, kind == 1u || kind == 3u || kind == 5u);
    let through = (back * ${n(GRASS_CANOPY.back)} + glow * ${n(GRASS_CANOPY.toward)}) * thin * albedo * ${v3(GRASS_CANOPY.tint)} * select(1.0, 1.3, flower > 0.5 && kind == ${KIND.BLOSSOM}u);
    // A thin waxy highlight along the blade (the rounded normal makes it a line), faded very near and far.
    var sheen = 0.0;
    if (calm < 1.0) {
        let H = normalize(L + V);
        let gloss = mix(24.0, 70.0, inAlbedo.a);
        sheen = pow(max(dot(N, H), 0.0), gloss) * 0.12 * (0.3 + 0.7 * t) * step3(0.6, 2.5, distance) * (1.0 - calm)
            * select(1.0, 0.25, kind == 1u || flower > 0.5);
    }

    let sun = frame.sunColor.rgb;
    let ambient = frame.ambient.rgb;
    let sky = frame.light.rgb;
    let overhead = 0.55 + 0.45 * dot(N, up);
    let bounce = frame.bounce.rgb * (0.6 + 0.4 * depth);
    let open = inLight.y;
    let lit = sun * (diffuse * albedo + through + sheen) * sunSeen + albedo * (ambient + sky * overhead * open + bounce);
    let night = albedo * vec3<f32>(mix(0.30, 0.06, day));
    let own = max(lit, night) * occlusion;
    // Toward the end of their reach, lit as the ground beyond lights its grass (terrainPass.wgsl.js, grassHue.wgsl.js
    // grassCanopy): the same canopy seen at the same slant, the same light and glow. Where they sink into the ground it
    // looks as they did. (By distance alone: a rule for views from above made a ring of blades unlike both sides.)
    // Toward the field's mean light as the blade covers less of what it is drawn over, and toward the ground's colour
    // at the end of the blades' reach.
    let lookW = unpack4x8unorm(in.look.w);
    // Per row as drawn; a flower's head by its true share (vsMain), its stem as thin as it is (2.5 mm).
    let stemCover = saturate(0.002 / (max(distance, 0.05) * frame.ambient.w * 1.6));
    let coverage = select(in.along.z, select(stemCover, lookW.w, flower > 0.5), kind == 6u || kind == ${KIND.BERRY}u);
    // Blades also toward the ground's colour at the end of their reach; every kind toward the field about it as it covers
    // less than it is drawn (a widened seed head or blade tip, pale and thin, lit as wide stood as speckle).
    let ownKind = kind <= 2u || kind == ${KIND.LEAF}u || kind == ${KIND.CARD}u || kind == ${KIND.PINNA}u;
    let far = select(0.0, max(select(0.0, step3(frame.dist.x * 0.3, frame.dist.x * 0.85, distance), ownKind), 1.0 - coverage), frame.cache.w != 1u);
    // The field about the blade, lit as the ground past the blades lights its grass (chooseBlade fieldLight).
    let ground = vec3<f32>(unpack2x16float(in.ground.x), unpack2x16float(in.ground.y).x);
    // (For measuring: every blade drawn as the field about it, GrassPass.teacher = 2.)
    if (frame.cache.w == 2u) { return ground; }
    // A tuft's stroke stands for its blades and the gaps between them: it takes the field's light about it (the light
    // the ground past the blades has, with its patches) and the tuft's shape on it, darker at the foot and lighter to
    // the tips, of mean 1 over the stroke's outline (vsMain: its width's middle by area is at t = 0.4155), a little
    // apart from tuft to tuft. Lit as one upright blade facing the camera, its foot showed whole where a tuft's lies hidden
    // among its blades: a band of dark stubble where strokes were wide enough to show their own light (pale toward
    // the sun), at whatever thickness.
    if (stroke) {
        let shaped = (1.0 + 0.35 * (t - 0.4155)) * mix(0.94, 1.06, inAlbedo.a);
        return ground * mix(shaped, 1.0, far);
    }
    if (far <= 0.0) { return own; }
    // A blade's own light and shade stay a little: the field keeps its grain.
    let grain = clamp(dot(own, vec3<f32>(0.333)) / max(dot(ground, vec3<f32>(0.333)), 1.0e-4), 0.6, 1.6);
    return mix(own, ground * mix(1.0, grain, 0.2), far);
}

@fragment
fn fsMain(in: Out) -> @location(0) vec4<f32> {
    // How much of its length a pixel spans, here: derivatives belong to the fragment stage, before any branch.
    let alongBlur = fwidth(in.along.x);
    ${perVertex ? 'return vec4<f32>(in.shaded, 1.0);' : 'return vec4<f32>(shadeBlade(in, alongBlur), 1.0);'}
}
`;
}
