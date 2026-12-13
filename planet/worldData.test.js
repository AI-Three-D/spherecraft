// Checks of the game's own world data (planet/world/*.json). Core tests use
// small fixtures instead (core/world/ecology/ecologyTestFixture.js,
// core/world/shaders/webgpu/terrainTestFixture.js).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ECO_TABLE_VEC4S, compileEcologyRegistry } from '../core/world/ecology/ecologyRegistry.js';
import { TerrainGenerationConfig } from '../templates/configs/terrainGenerationConfig.js';

const read = name => JSON.parse(readFileSync(new URL(`./world/${name}`, import.meta.url), 'utf8'));

describe('game world data', () => {
    it('compiles the game\'s ecology.json without errors', () => {
        const r = compileEcologyRegistry(read('ecology.json'));
        expect(r.errors).toEqual([]);
        expect(r.ecosystems.map(e => e.id)).toEqual(['mire', 'marsh', 'boreal', 'hemiboreal', 'temperate', 'tropical', 'cold-desert', 'hot-desert']);
        expect(r.table.length).toBe(ECO_TABLE_VEC4S * 4);
        expect(r.table[0]).toBe(8);
        expect(r.table[1]).toBe(r.stands.length);
    });
    it('accepts the game\'s terrain.json as terrain generation settings', () => {
        expect(() => new TerrainGenerationConfig(read('terrain.json'))).not.toThrow();
    });
});
