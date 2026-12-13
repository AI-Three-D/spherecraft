// core/world/ecology/ecologyTestFixture.js
//
// A small ecosystem registry for core tests, cut down from the game's
// planet/world/ecology.json so core tests do not read application data.
// Two ecosystems: a treeless marsh, and boreal forest with a spruce stand
// (moss floor), a pine heath (moss and lichen floor) and a clearing.
// The game's own file is checked in planet/worldData.test.js.
// Modularization step M11 replaces this with the engine's default pack.

/** @returns {object} a fresh copy, safe to mutate */
export function ecologyTestFixture() {
    return structuredClone(ECOLOGY_FIXTURE);
}

const ECOLOGY_FIXTURE = Object.freeze({
    ecosystems: [
        {
            id: 'marsh',
            match: { cover: 'marsh', temperatureC: [26, 45], humidity: [0, 1], minShare: 0.35 },
            stands: [
                { id: 'reed-bed', share: 0.55, trees: [] },
                { id: 'sedge-fen', share: 0.45, trees: [] },
            ],
            ground: [
                { type: 'pool', stands: ['reed-bed'], cover: 0.32 },
                { type: 'reed', where: 'open', stands: ['reed-bed'], weight: 1 },
                { type: 'sedge', where: 'open', stands: ['sedge-fen'], weight: 0.9 },
                { type: 'moss', where: 'open', stands: ['sedge-fen'], cover: 0.25 },
            ],
            rocks: { boulders: 0.002, stones: 0.02 },
        },
        {
            id: 'boreal',
            match: { cover: 'forest', temperatureC: [5, 21], humidity: [0.35, 1] },
            stands: [
                {
                    id: 'spruce', share: 0.5,
                    trees: [{ species: 'forest:norway-spruce', share: 0.85 }, { species: 'forest:birch', share: 0.15 }],
                    canopy: { cover: [0.6, 0.9], top: [16, 28], crownLAI: [4, 7] },
                },
                {
                    id: 'pine-heath', share: 0.4,
                    trees: [{ species: 'forest:scots-pine', share: 1 }],
                    canopy: { cover: [0.3, 0.6], top: [14, 24], crownLAI: [2, 4] },
                },
                { id: 'clearing', share: 0.1, trees: [] },
            ],
            ground: [
                { type: 'moss', where: 'under', stands: ['spruce'], cover: 0.85 },
                { type: 'moss', where: 'under', stands: ['pine-heath'], cover: 0.45 },
                { type: 'lichen', where: 'under', stands: ['pine-heath'], cover: 0.35 },
                { type: 'bilberry', where: 'under', stands: ['spruce', 'pine-heath'], weight: 0.5 },
                { type: 'fern', where: 'under', stands: ['spruce'], light: [0.1, 0.5] },
            ],
            rocks: { boulders: 0.008, stones: 0.2 },
            deadfall: { logs: 0.005, stumps: 0.008, bark: ['spruce', 'pine', 'birch'] },
            fungi: { mushrooms: 0.08, kinds: ['bolete', 'russula'] },
        },
    ],
});
