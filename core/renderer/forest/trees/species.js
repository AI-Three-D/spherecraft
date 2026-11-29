// Species of the procedural forest, by the ecology registry's ids (wizard_game/world/ecology.json). Colours are
// linear. Lengths are metres at the archetype's own size; instances scale them by stand top and competition.
//
// barkStyle (forest shader): 0 furrowed, 1 birch, 2 smooth (beech), 3 scaly (spruce), 4 palm rings, 5 dead stub,
// 6 pine's upper orange bark, 7 smooth tropical.

const common = { flare: 0.3, lean: 0.03, trunkNoise: 0.02, branchNoise: 0.3, buttress: null };

export const SPECIES = Object.freeze({
    spruce: {
        id: 'forest:norway-spruce', family: 'spruce', barkStyle: 3, barkColor: [0.11, 0.07, 0.05],
        crownShape: 'cone', shadeTolerant: true, crownWidthPerHeight: 0.2,
        params: {
            ...common, height: 24, crownBase: 0.2, crownRadius: 2.7, trunkRadius: 0.3, flare: 0.35,
            whorlSpacing: 0.44, perWhorl: 5, branchElevation: [-0.3, 0.42], droop: 0.22, tipUp: 0.55,
            sprayStep: 0.111, sprayLength: 0.6, hang: [0.45, 1.05], sprayWidth: 0.204, sprayFold: 0.55,
            leafColor: [0.026, 0.058, 0.03], leafVariation: 0.14, tipColor: [0.055, 0.1, 0.035],
        },
    },
    pine: {
        id: 'forest:scots-pine', family: 'pine', barkStyle: 0, barkColor: [0.12, 0.085, 0.065],
        crownShape: 'pine', shadeTolerant: false, crownWidthPerHeight: 0.26,
        params: {
            ...common, height: 23, crownBase: 0.6, crownRadius: 3.2, trunkRadius: 0.29, flare: 0.25,
            needlesPerTuft: 12, tuftLength: 0.408, tuftWidth: 0.09,
            leafColor: [0.045, 0.078, 0.045], leafVariation: 0.12,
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
    oak: {
        id: 'forest:oak', family: 'broadleaf', barkStyle: 0, barkColor: [0.12, 0.1, 0.085],
        crownShape: 'dome', shadeTolerant: false, crownWidthPerHeight: 0.5,
        params: {
            stemInCrown: 0.1, segment: 0.5, influence: 9, attractors: 4590, shellWeight: 0.6, clumpScale: 2.6, clump: [0.38, 0.6], tropism: 0.02, jitter: 0.3, tipRadius: 0.012, leafyBelow: 9, innerLeafChance: 0.8,
            ...common, height: 23, crownBase: 0.3, crownRadius: 7, trunkRadius: 0.55, flare: 0.5, lean: 0.06,
            trunkNoise: 0.05, forkAt: 0.38, forks: 3, forkSpread: 0.7, envelope: 'dome', limbs: 16,
            limbAngle: [1.35, 0.8], limbLength: 0.95, limbBend: 0.05, limbDroop: 0.05, limbRadius: 0.5, branchNoise: 0.65,
            branchDensity: 2, branchAngle: 1.0, branchRise: 0.05, branchLength: 0.65, branchBend: 0.02, branchDroop: 0.05,
            twigDensity: 3, twigLength: 0.45, twigRise: 0.1, twigDroop: 0, clusterRadius: 0.66, leavesPerCluster: 25,
            leafLength: 0.253, leafWidth: 0.161, leafFold: 0.3, flatSprays: 0.2, leafUp: 0.5, shellDepth: 0.55,
            leafColor: [0.045, 0.1, 0.028], leafVariation: 0.16,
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
/** Archetypes per species (different seeds and proportions). */
export const VARIANTS = 2;
