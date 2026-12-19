// The planet-cut modes in a game data config (?planetCut=N), shared by the game page (planet/index.html) and the
// harnesses that build the terrain generator themselves (carve_lab/tileSource.js), so both draw the same ground.
// Mode 4 is the erosion oracle's terrain (?oracle=NAME: the export tools/erosion-oracle/game-data/NAME).
import { oracleExportUrl } from '../core/world/terrain-generator/planetCutPreview.js';

/**
 * Applies mode to every enabled planet of gameDataConfig. With water false (harnesses without a water service) the
 * oracle's ground is drawn without the rivers' carve and without its lakes.
 */
export function applyPlanetCut(gameDataConfig, planetCutMode, { search = globalThis.location?.search ?? '', water = true } = {}) {
    if (!planetCutMode) return;
    for (const planet of gameDataConfig.planets) if (planet.enabled) {
        planet.terrain.regionalTerrain = { enabled: true, cells: 128, seamCells: 4, planetCutMode };
        planet.terrain.waterGraph = { ...planet.terrain.waterGraph,
            rivers: { ...planet.terrain.waterGraph?.rivers, enabled: false } };
        // The erosion oracle owns the terrain and the water: none of the game's own lakes,
        // pits or channels; the water service publishes the oracle's lakes and rivers (the
        // game carves the rivers' channels into the oracle's terrain) and draws the sea.
        // ?oracleRivers=0: the oracle's terrain and lakes alone.
        if (planetCutMode === 4) {
            const oracleData = oracleExportUrl(search);
            const rivers = water && new URLSearchParams(search).get('oracleRivers') !== '0';
            planet.terrain.features = { ...planet.terrain.features,
                lakeBasins: false, erosionSeeds: false, riverCarve: false, waterCarve: rivers };
            planet.terrain.waterGraph = { ...planet.terrain.waterGraph, enabled: water,
                oracleLakes: water ? { lakes: new URL('lakes.json', oracleData).href,
                    rivers: rivers ? new URL('rivers.json', oracleData).href : null } : null,
                carve: { ...planet.terrain.waterGraph?.carve, enabled: rivers } };
        }
    }
}
