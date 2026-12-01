// Species of the procedural forest, by the ecology registry's ids (wizard_game/world/ecology.json). Colours are
// linear. Lengths are metres at the archetype's own size; instances scale them by stand top and competition.
//
// barkStyle (forestShading.wgsl.js treeBarkSurface): 0 furrowed (oak), 1 birch, 2 smooth (beech), 3 scaly (spruce),
// 4 palm rings, 5 dead wood, 6 pine's upper orange flakes, 7 smooth tropical, 8 pine's lower plates, 9 alder, 10 maple.

const common = { flare: 0.3, lean: 0.03, trunkNoise: 0.02, branchNoise: 0.3, buttress: null };

export const SPECIES = Object.freeze({
    spruce: {
        id: 'forest:norway-spruce', family: 'spruce', barkStyle: 3, barkColor: [0.115, 0.104, 0.097],
        crownShape: 'cone', shadeTolerant: true, crownWidthPerHeight: 0.2,
        params: {
            ...common, height: 24, crownBase: 0.2, crownRadius: 2.7, trunkRadius: 0.3, flare: 0.35,
            whorlSpacing: 0.44, perWhorl: 5, branchElevation: [-0.3, 0.42], droop: 0.22, tipUp: 0.55,
            sprayStep: 0.111, sprayLength: 0.6, hang: [0.45, 1.05], sprayWidth: 0.204, sprayFold: 0.55,
            leafColor: [0.03, 0.064, 0.036], leafVariation: 0.18, tipColor: [0.06, 0.105, 0.04],
        },
    },
    pine: {
        id: 'forest:scots-pine', family: 'pine', barkStyle: 8, barkColor: [0.13, 0.095, 0.075],
        crownShape: 'pine', shadeTolerant: false, crownWidthPerHeight: 0.26,
        params: {
            ...common, height: 23, crownBase: 0.6, crownRadius: 3.2, trunkRadius: 0.34, flare: 0.3,
            leafColor: [0.038, 0.064, 0.048], leafVariation: 0.14, tipColor: [0.062, 0.092, 0.055],
        },
    },
    birch: {
        id: 'forest:birch', family: 'broadleaf', barkStyle: 1, barkColor: [0.46, 0.45, 0.42],
        crownShape: 'ovoid', shadeTolerant: false, crownWidthPerHeight: 0.32,
        params: {
            stemInCrown: 0.9, segment: 0.34, influence: 8, attractors: 2890, shellWeight: 0.44, clumpScale: 1.3, clump: [0.3, 0.6], tropism: -0.06, jitter: 0.12, tipRadius: 0.009, leafyBelow: 7, innerLeafChance: 0.8,
            ...common, height: 19, crownBase: 0.38, crownRadius: 3.1, trunkRadius: 0.17, flare: 0.2, lean: 0.07,
            trunkNoise: 0.035, forkAt: 0, envelope: 'ovoid', limbs: 24, limbAngle: [0.55, 0.28], limbLength: 1.0,
            limbBend: 0.05, limbDroop: 0, limbRadius: 0.35, branchNoise: 0.3, branchDensity: 1.7, branchAngle: 0.7,
            branchRise: -0.1, branchLength: 0.55, branchBend: 0, branchDroop: 0.3, twigDensity: 2.2, twigLength: 0.75,
            twigRise: 0, twigDroop: 0.55, clusterRadius: 0.36, leavesPerCluster: 14, leafLength: 0.218, leafWidth: 0.149,
            leafFold: 0.2, flatSprays: 0, leafUp: 0.4, shellDepth: 0.6,
            leafColor: [0.07, 0.15, 0.032], leafVariation: 0.18,
        },
    },
    // Grey alder: a straight central stem through a narrow, rounded crown; rounded, blunt dark leaves; smooth dark grey
    // bark with lenticels, finely fissured at the foot of old trees.
    alder: {
        id: 'forest:grey-alder', family: 'broadleaf', barkStyle: 9, barkColor: [0.085, 0.08, 0.072],
        crownShape: 'ovoid', shadeTolerant: false, crownWidthPerHeight: 0.3,
        params: {
            stemInCrown: 0.85, segment: 0.36, influence: 8, attractors: 2600, shellWeight: 0.5, clumpScale: 1.4, clump: [0.3, 0.6], tropism: 0.02, jitter: 0.12, tipRadius: 0.009, leafyBelow: 7, innerLeafChance: 0.8,
            ...common, height: 17, crownBase: 0.3, crownRadius: 3.0, trunkRadius: 0.17, flare: 0.25, lean: 0.05,
            trunkNoise: 0.025, forkAt: 0, envelope: 'ovoid', limbs: 22, limbAngle: [0.85, 0.35], limbLength: 0.9,
            limbBend: 0.04, limbDroop: 0.02, limbRadius: 0.35, branchNoise: 0.3, branchDensity: 1.8, branchAngle: 0.75,
            branchRise: 0.05, branchLength: 0.55, branchBend: 0.02, branchDroop: 0.1, twigDensity: 2.4, twigLength: 0.6,
            twigRise: 0.05, twigDroop: 0.15, clusterRadius: 0.4, leavesPerCluster: 14, leafLength: 0.24, leafWidth: 0.2,
            leafFold: 0.15, flatSprays: 0.3, leafUp: 0.55, shellDepth: 0.55,
            leafColor: [0.034, 0.075, 0.026], leafVariation: 0.14,
        },
    },
    // Norway maple: a broad, rounded crown on a short stem forking into a few limbs; big palmate leaves, fresh green;
    // grey bark in shallow, interlacing ridges.
    maple: {
        id: 'forest:norway-maple', family: 'broadleaf', barkStyle: 10, barkColor: [0.12, 0.112, 0.1],
        crownShape: 'dome', shadeTolerant: true, crownWidthPerHeight: 0.45,
        params: {
            stemInCrown: 0.25, segment: 0.46, influence: 9, attractors: 4000, shellWeight: 0.62, clumpScale: 2.2, clump: [0.3, 0.58], tropism: 0.08, jitter: 0.14, tipRadius: 0.011, leafyBelow: 9, innerLeafChance: 0.85,
            ...common, height: 21, crownBase: 0.3, crownRadius: 5.6, trunkRadius: 0.36, flare: 0.35, lean: 0.04,
            trunkNoise: 0.02, forkAt: 0.42, forks: 3, forkSpread: 0.6, envelope: 'dome', limbs: 18,
            limbAngle: [1.0, 0.5], limbLength: 0.9, limbBend: 0.06, limbDroop: 0.03, limbRadius: 0.45, branchNoise: 0.3,
            branchDensity: 2.1, branchAngle: 0.9, branchRise: 0.08, branchLength: 0.6, branchBend: 0.04, branchDroop: 0.08,
            twigDensity: 2.8, twigLength: 0.5, twigRise: 0.1, twigDroop: 0.05, clusterRadius: 0.62, leavesPerCluster: 9,
            leafLength: 0.36, leafWidth: 0.38, leafShape: 'palmate', leafFold: 0.12, flatSprays: 0.6, leafUp: 0.7, shellDepth: 0.5,
            leafColor: [0.05, 0.12, 0.03], leafVariation: 0.14,
        },
    },
    beech: {
        id: 'forest:beech', family: 'broadleaf', barkStyle: 2, barkColor: [0.17, 0.17, 0.16],
        crownShape: 'dome', shadeTolerant: true, crownWidthPerHeight: 0.42,
        params: {
            stemInCrown: 0.22, segment: 0.48, influence: 9, attractors: 4590, shellWeight: 0.64, clumpScale: 2.2, clump: [0.3, 0.55], tropism: 0.12, jitter: 0.1, tipRadius: 0.011, leafyBelow: 9, innerLeafChance: 0.88,
            ...common, height: 27, crownBase: 0.36, crownRadius: 6.2, trunkRadius: 0.42, flare: 0.42, lean: 0.03,
            trunkNoise: 0.015, forkAt: 0.48, forks: 3, forkSpread: 0.45, envelope: 'dome', limbs: 18,
            limbAngle: [1.1, 0.5], limbLength: 0.9, limbBend: 0.1, limbDroop: 0.03, limbRadius: 0.45, branchNoise: 0.25,
            branchDensity: 2.2, branchAngle: 0.9, branchRise: 0.05, branchLength: 0.6, branchBend: 0.05, branchDroop: 0.1,
            twigDensity: 3, twigLength: 0.5, twigRise: 0.1, twigDroop: 0, clusterRadius: 0.576, leavesPerCluster: 22,
            leafLength: 0.241, leafWidth: 0.149, leafFold: 0.1, flatSprays: 0.7, leafUp: 0.7, shellDepth: 0.5,
            leafColor: [0.055, 0.13, 0.03], leafVariation: 0.15,
        },
    },
    // Pedunculate oak: a short, stout bole into a broad, irregular crown of heavy, crooked limbs that spread wide, gaps
    // between its leaf clumps; lobed leaves; grey-brown bark in a net of deep ridges.
    oak: {
        id: 'forest:oak', family: 'broadleaf', barkStyle: 0, barkColor: [0.165, 0.145, 0.124],
        crownShape: 'dome', shadeTolerant: false, crownWidthPerHeight: 0.5,
        params: {
            stemInCrown: 0.1, segment: 0.5, influence: 9, attractors: 3900, shellWeight: 0.38, clumpScale: 2.6, clump: [0.34, 0.58], tropism: -0.05, jitter: 0.3, tipRadius: 0.012, leafyBelow: 12, innerLeafChance: 0.92,
            ...common, height: 21, crownBase: 0.2, crownRadius: 9.5, trunkRadius: 0.66, flare: 0.55, lean: 0.06,
            trunkNoise: 0.06, forkAt: 0.38, forks: 3, forkSpread: 0.7, envelope: 'dome', limbs: 16,
            limbAngle: [1.35, 0.8], limbLength: 0.95, limbBend: 0.05, limbDroop: 0.05, limbRadius: 0.5, branchNoise: 0.65,
            branchDensity: 2, branchAngle: 1.0, branchRise: 0.05, branchLength: 0.65, branchBend: 0.02, branchDroop: 0.05,
            twigDensity: 3, twigLength: 0.45, twigRise: 0.1, twigDroop: 0, clusterRadius: 0.78, leavesPerCluster: 11,
            leafLength: 0.33, leafWidth: 0.22, leafShape: 'lobed', leafFold: 0.25, flatSprays: 0.25, leafUp: 0.5, shellDepth: 0.55,
            leafColor: [0.04, 0.092, 0.024], leafVariation: 0.16,
        },
    },
    // Small-leaved lime: a tall, straight stem through a dense, domed-ovoid crown, few gaps; heart-shaped leaves, fresh
    // green; grey bark in shallow, interlacing ridges.
    lime: {
        id: 'forest:small-leaved-lime', family: 'broadleaf', barkStyle: 10, barkColor: [0.105, 0.1, 0.09],
        crownShape: 'ovoid', shadeTolerant: true, crownWidthPerHeight: 0.38,
        params: {
            stemInCrown: 0.6, segment: 0.44, influence: 9, attractors: 4200, shellWeight: 0.7, clumpScale: 2.0, clump: [0.26, 0.5], tropism: 0.04, jitter: 0.14, tipRadius: 0.01, leafyBelow: 9, innerLeafChance: 0.85,
            ...common, height: 26, crownBase: 0.25, crownRadius: 5.6, trunkRadius: 0.5, flare: 0.4, lean: 0.03,
            trunkNoise: 0.02, forkAt: 0, envelope: 'ovoid', limbs: 20,
            limbAngle: [0.95, 0.4], limbLength: 0.9, limbBend: 0.05, limbDroop: 0.04, limbRadius: 0.4, branchNoise: 0.3,
            branchDensity: 2.2, branchAngle: 0.85, branchRise: 0.05, branchLength: 0.55, branchBend: 0.04, branchDroop: 0.12,
            twigDensity: 2.8, twigLength: 0.5, twigRise: 0.05, twigDroop: 0.1, clusterRadius: 0.5, leavesPerCluster: 18,
            leafLength: 0.21, leafWidth: 0.19, leafFold: 0.12, flatSprays: 0.55, leafUp: 0.65, shellDepth: 0.5,
            leafColor: [0.05, 0.115, 0.03], leafVariation: 0.13,
        },
    },
    // Hazel: a shrub of several stems from the root, fanning out into a rounded crown; round, soft leaves in flat sprays;
    // smooth, shiny grey-brown bark with pale lenticels. Sized by itself, not by the stand's canopy (shrub).
    hazel: {
        id: 'forest:hazel', family: 'broadleaf', barkStyle: 9, barkColor: [0.15, 0.12, 0.095], shrub: true,
        crownShape: 'dome', shadeTolerant: true, crownWidthPerHeight: 0.6,
        params: {
            stems: 7, stemSpread: 0.32, stemInCrown: 0.45, segment: 0.22, influence: 8, attractors: 1500, shellWeight: 0.6, clumpScale: 1.0, clump: [0.3, 0.55], tropism: 0.0, jitter: 0.16, tipRadius: 0.005, leafyBelow: 7, innerLeafChance: 0.8,
            ...common, height: 5.5, crownBase: 0.18, crownRadius: 2.8, trunkRadius: 0.055, flare: 0.1, lean: 0.04,
            trunkNoise: 0.04, forkAt: 0, envelope: 'dome', limbs: 10,
            limbAngle: [0.8, 0.4], limbLength: 0.9, limbBend: 0.05, limbDroop: 0.08, limbRadius: 0.5, branchNoise: 0.3,
            branchDensity: 1.8, branchAngle: 0.8, branchRise: 0.0, branchLength: 0.6, branchBend: 0.03, branchDroop: 0.2,
            twigDensity: 2.2, twigLength: 0.45, twigRise: 0.0, twigDroop: 0.15, clusterRadius: 0.3, leavesPerCluster: 11,
            leafLength: 0.13, leafWidth: 0.12, leafFold: 0.15, flatSprays: 0.7, leafUp: 0.55, shellDepth: 0.55,
            leafColor: [0.052, 0.11, 0.03], leafVariation: 0.15,
        },
    },
    tropical: {
        id: 'forest:canopy-broadleaf', family: 'broadleaf', barkStyle: 7, barkColor: [0.11, 0.095, 0.08],
        crownShape: 'umbrella', shadeTolerant: true, crownWidthPerHeight: 0.42,
        params: {
            stemInCrown: 0.08, segment: 0.55, influence: 9, attractors: 3910, shellWeight: 0.68, clumpScale: 3.0, clump: [0.35, 0.6], tropism: 0.1, jitter: 0.15, tipRadius: 0.013, leafyBelow: 9, innerLeafChance: 0.8,
            ...common, height: 32, crownBase: 0.58, crownRadius: 7, trunkRadius: 0.45, flare: 0.3,
            buttress: { count: 5, height: 2.6, strength: 1.3 }, lean: 0.03, trunkNoise: 0.02, forkAt: 0.62, forks: 4,
            forkSpread: 0.8, envelope: 'umbrella', limbs: 14, limbAngle: [1.2, 0.9], limbLength: 1.0, limbBend: 0.08,
            limbDroop: 0.02, limbRadius: 0.45, branchNoise: 0.35, branchDensity: 2, branchAngle: 0.9, branchRise: 0.1,
            branchLength: 0.6, branchBend: 0.05, branchDroop: 0.05, twigDensity: 3, twigLength: 0.5, twigRise: 0.15,
            twigDroop: 0, clusterRadius: 0.744, leavesPerCluster: 20, leafLength: 0.368, leafWidth: 0.184, leafFold: 0.15,
            flatSprays: 0.4, leafUp: 0.7, shellDepth: 0.45, leafColor: [0.032, 0.08, 0.024], leafVariation: 0.16,
        },
    },
    emergent: {
        id: 'forest:emergent', family: 'broadleaf', barkStyle: 7, barkColor: [0.12, 0.105, 0.09],
        crownShape: 'umbrella', shadeTolerant: false, crownWidthPerHeight: 0.42,
        params: {
            stemInCrown: 0.08, segment: 0.7, influence: 9, attractors: 4420, shellWeight: 0.68, clumpScale: 4.0, clump: [0.35, 0.6], tropism: 0.08, jitter: 0.15, tipRadius: 0.014, leafyBelow: 9, innerLeafChance: 0.8,
            ...common, height: 46, crownBase: 0.7, crownRadius: 11, trunkRadius: 0.75, flare: 0.3,
            buttress: { count: 5, height: 4, strength: 1.8 }, lean: 0.02, trunkNoise: 0.015, forkAt: 0.72, forks: 4,
            forkSpread: 0.95, envelope: 'umbrella', limbs: 16, limbAngle: [1.25, 1.0], limbLength: 1.0, limbBend: 0.06,
            limbDroop: 0.02, limbRadius: 0.4, branchNoise: 0.35, branchDensity: 1.8, branchAngle: 0.9, branchRise: 0.1,
            branchLength: 0.6, branchBend: 0.05, branchDroop: 0.05, twigDensity: 3, twigLength: 0.6, twigRise: 0.15,
            twigDroop: 0, clusterRadius: 0.9, leavesPerCluster: 21, leafLength: 0.391, leafWidth: 0.196, leafFold: 0.15,
            flatSprays: 0.4, leafUp: 0.7, shellDepth: 0.4, leafColor: [0.04, 0.09, 0.028], leafVariation: 0.16,
        },
    },
    palm: {
        id: 'forest:palm', family: 'palm', barkStyle: 4, barkColor: [0.1, 0.085, 0.065],
        crownShape: 'palm', shadeTolerant: true, crownWidthPerHeight: 0.28,
        params: {
            ...common, height: 16, trunkRadius: 0.2, curve: 0.08, crownRadius: 4.2, fronds: 16, frondLength: 4.4,
            leafletStep: 0.13, leafletLength: 0.78, leafletWidth: 0.105, leafColor: [0.055, 0.115, 0.028], leafVariation: 0.12,
        },
    },
});

/** The registry's species ids to species keys. */
export const SPECIES_BY_ID = Object.freeze(Object.fromEntries(Object.entries(SPECIES).map(([key, s]) => [s.id, key])));
export const SPECIES_KEYS = Object.freeze(Object.keys(SPECIES));
/**
 * Forest-grown forms (treeSkeleton.js growSkeleton): trees grown in a closed stand shed their lower branches, so the
 * crown starts high on a clear, stouter bole and the floor beneath is open to walk and see through. Per species: the
 * crown's base (share of the height) and the trunk's radius factor for its mature and old forms, and which mature
 * variants take it (a spruce's second keeps its branches low: some spruces branch to the ground). Pine is not listed:
 * its crown is high already.
 */
export const FOREST_GROWN = Object.freeze({
    spruce: { crownBase: 0.46, trunk: 1.2, variants: [0] },
    birch: { crownBase: 0.52, trunk: 1.25, variants: [0, 1] },
    alder: { crownBase: 0.46, trunk: 1.25, variants: [0, 1] },
    maple: { crownBase: 0.42, trunk: 1.2, variants: [0, 1] },
    beech: { crownBase: 0.46, trunk: 1.2, variants: [0, 1] },
    oak: { crownBase: 0.34, trunk: 1.15, variants: [0, 1] },
    lime: { crownBase: 0.42, trunk: 1.2, variants: [0, 1] },
});
/**
 * Archetypes per species, by form: two mature trees, a young one (sapling to pole: branches low, a narrow crown), an old
 * one (a thick, crooked trunk, a wide crown of heavy limbs) and a dead snag (a broken trunk, stubs, no foliage).
 */
export const FORMS = Object.freeze(['mature', 'mature', 'young', 'old', 'snag']);
export const FORM_INDEX = Object.freeze({ mature: 0, young: 2, old: 3, snag: 4 });
export const VARIANTS = FORMS.length;
/** Shares of a species' trees by age (young, old, snag); the rest are mature. Young trees and snags carry no cover. */
const AGES = Object.freeze({
    spruce: [0.25, 0.1, 0.03], pine: [0.14, 0.2, 0.045], birch: [0.1, 0.06, 0.04], beech: [0.25, 0.12, 0.02],
    oak: [0.08, 0.22, 0.02], tropical: [0.25, 0.1, 0.02], emergent: [0.05, 0.15, 0.02], palm: [0.2, 0.05, 0.02],
    alder: [0.18, 0.1, 0.05], maple: [0.22, 0.1, 0.02], lime: [0.2, 0.12, 0.02], hazel: [0.18, 0.15, 0.0],
});
/** Per species key in SPECIES_KEYS order: 1 for a shrub (sized by itself, under the canopy), else 0. */
export const speciesShrubs = () => Object.keys(SPECIES).map(k => (SPECIES[k].shrub ? 1 : 0));
/** Per species key in SPECIES_KEYS order: [young, old, snag] shares. */
export const speciesAges = () => Object.keys(SPECIES).map(k => AGES[k] ?? [0.15, 0.1, 0.02]);
