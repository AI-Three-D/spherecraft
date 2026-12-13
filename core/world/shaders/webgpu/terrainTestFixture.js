// core/world/shaders/webgpu/terrainTestFixture.js
//
// Terrain generation settings for core shader tests, with every landform on
// (taken from the game's planet/world/terrain.json at the time core tests
// stopped reading application data). The game's own file is checked in
// planet/worldData.test.js. Modularization step M11 replaces this with the
// engine's default pack.

export const ALL_LANDFORMS_TERRAIN = Object.freeze({
    biomeLandscape: { preset: 'earth' },
    mountainRangeModel: 'directional',
    foothills: { model: 'regional' },
    landformDetails: {
        rangeValleys: true,
        regionalRollingHills: true,
        coastalHills: true,
        coves: true,
        oceanShelves: true,
    },
    tectonicRelief: {
        enabled: true,
        plateCount: 18,
        mountainReliefM: 2400,
        interiorReliefM: 560,
        lowlandReliefM: 220,
        coastalReliefM: 1050,
    },
    calderas: { enabled: true },
    fjords: true,
    inlandLandforms: { fells: true },
    erosionFilter: {
        octaves: 4,
        gain: 0.45,
        sharpSlopeStart: 0.08,
        styleStrength: [0.8, 1.14],
        styleRidgeRounding: [0.44, 0.27],
        styleCreaseRounding: [0.34, 0.16],
    },
    noiseProfile: { mountainBias: 2.65, hillBias: 2.3 },
});
