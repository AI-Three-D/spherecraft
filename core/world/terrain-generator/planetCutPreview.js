// Debug-only displacement atlas exported by tools/planet-solve/cutAtlas.mjs.
// Mode 4 instead loads the erosion oracle's terrain atlas (tools/erosion-oracle/game/exportAtlas.mjs).
export const PLANET_CUT_MODES = Object.freeze(['current terrain', 'coarse displacement', 'river profile', 'combined',
    'erosion oracle']);
export const PLANET_CUT_ORACLE = 4;
// The oracle atlas encoding: uint16 = round((metres + offset) * scale); 0 = none.
export const ORACLE_ATLAS_OFFSET_M = 4096;
export const ORACLE_ATLAS_SCALE = 4;

/**
 * The oracle export the game reads: tools/erosion-oracle/game-data/NAME (?oracle=NAME; current by default). A name is
 * letters, digits, '.', '_' and '-'.
 */
export function oracleExportName(search = globalThis.location?.search ?? '') {
    const name = new URLSearchParams(search).get('oracle');
    if (name === null || name === '') return 'current';
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return name;
    console.warn(`[oracle] ?oracle=${name}: not an export name; using current`);
    return 'current';
}

/** The oracle export's directory (oracle.json, oracle.bin.gz, lakes.json, rivers.json, wetness.json, wetness.bin.gz). */
export function oracleExportUrl(search) {
    return new URL(`../../../tools/erosion-oracle/game-data/${oracleExportName(search)}/`, import.meta.url);
}

async function fetchAtlas(device, path, span, label, layers = 6) {
    const response = await fetch(path);
    if (!response.ok || !response.body) throw new Error(`The ${label} is unavailable.`);
    const data = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    if (data.byteLength !== layers * span ** 2 * 4) throw new Error(`Invalid ${label} extent.`);
    const texture = device.createTexture({
        label, size: [span, span, layers], format: 'rg16uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture }, data, { bytesPerRow: span * 4, rowsPerImage: span }, [span, span, layers]);
    return { texture, byteLength: data.byteLength };
}

async function loadOracleAtlas(device, generator) {
    const name = oracleExportName(), path = new URL('oracle.json', oracleExportUrl());
    const metaResponse = await fetch(path);
    if (!metaResponse.ok) throw new Error(`The erosion oracle has no game atlas (tools/erosion-oracle/game-data/${name}).`);
    const metadata = await metaResponse.json();
    const { radius, seed, span, offset, scale, format, layers = 6 } = metadata;
    // an export is made for one planet: a larger one needs its own (wizard_game/planetScale.js)
    if (radius !== generator.planetConfig.radius) {
        throw new Error(`The erosion oracle export ${name} is for a planet of radius ${radius} m, not `
            + `${generator.planetConfig.radius} m: open the game at ?planetRadius=${radius}, or build an export for this radius.`);
    }
    if (format !== 'erosion-oracle-atlas-v1' || seed !== generator.seed
        || offset !== ORACLE_ATLAS_OFFSET_M || scale !== ORACLE_ATLAS_SCALE
        || !Number.isInteger(span) || span < 2 || span > device.limits.maxTextureDimension2D
        || !Number.isInteger(layers) || layers < 6 || layers === 7 || layers > device.limits.maxTextureArrayLayers) {
        throw new Error('The erosion oracle atlas belongs to a different world or format.');
    }
    // layers 6 and up: the site windows' table and nodes (exportAtlas.mjs)
    const atlas = await fetchAtlas(device, new URL('oracle.bin.gz', path), span, 'erosion oracle atlas', layers);
    const wetness = await loadOracleWetness(device, path, { radius, span }).catch(error => {
        atlas.texture.destroy();
        throw error;
    });
    const stored = await loadStoredDetail(device, path, { radius }).catch(error => {
        atlas.texture.destroy(); wetness?.texture.destroy();
        throw error;
    });
    return { ...atlas, byteLength: atlas.byteLength + (wetness?.byteLength ?? 0) + (stored?.byteLength ?? 0), wetness: wetness?.texture ?? null,
        wetnessMetadata: wetness?.metadata ?? null, metadata, stored };
}

/**
 * The export's ground wetness, if it has one (tools/erosion-oracle/game/wetness.mjs: wetness.json, wetness.bin.gz):
 * at each node of the atlas's six faces, the share of the ground the drainage keeps wet through (r8unorm). An export
 * without it (made before) gives null, and mires follow flat ground.
 */
async function loadOracleWetness(device, path, { radius, span }) {
    const metaResponse = await fetch(new URL('wetness.json', path));
    if (!metaResponse.ok) return null;
    const metadata = await metaResponse.json();
    if (metadata.format !== 'erosion-oracle-wetness-v1' || metadata.radius !== radius || metadata.span !== span || metadata.layers !== 6) {
        throw new Error('The erosion oracle wetness belongs to a different export or format.');
    }
    const response = await fetch(new URL('wetness.bin.gz', path));
    if (!response.ok || !response.body) throw new Error('The erosion oracle wetness is unavailable.');
    const data = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    if (data.byteLength !== 6 * span * span) throw new Error('Invalid erosion oracle wetness extent.');
    const texture = device.createTexture({
        label: 'erosion oracle wetness', size: [span, span, 6], format: 'r8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture }, data, { bytesPerRow: span, rowsPerImage: span }, [span, span, 6]);
    return { texture, byteLength: 6 * span * span, metadata };
}

/**
 * The export's stored level below L1, if it has one (tools/erosion-oracle/codec/buildStoredDetail.mjs: detail.json,
 * detail.bin.gz): pages of P x P cells of the face grid N with an apron of 2 a side, already decoded, (P + 4)^2 float32
 * each in page order, and the page table (6 x (N / P)^2 uint32, slot + 1, 0 = none). ?storedDetail=0 leaves it out.
 */
async function loadStoredDetail(device, path, { radius }) {
    if (new URLSearchParams(globalThis.location?.search ?? '').get('storedDetail') === '0') return null;
    const metaResponse = await fetch(new URL('detail.json', path));
    if (!metaResponse.ok) return null;
    const metadata = await metaResponse.json();
    const { N, P, apron = 2, pages } = metadata;
    if (metadata.format !== 'oracle-stored-detail-v1' || metadata.radius !== radius || N % P !== 0) {
        throw new Error('The stored detail belongs to a different export or format.');
    }
    const response = await fetch(new URL('detail.bin.gz', path));
    if (!response.ok || !response.body) throw new Error('The stored detail is unavailable.');
    const data = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    const T = N / P, S = P + 2 * apron, tableBytes = 6 * T * T * 4;
    if (data.byteLength !== tableBytes + pages * S * S * 4) throw new Error('Invalid stored detail extent.');
    const perRow = Math.max(1, Math.floor(Math.min(device.limits.maxTextureDimension2D, 8192) / S));
    const rows = Math.max(1, Math.ceil(pages / perRow));
    const table = device.createTexture({ label: 'stored detail table', size: [T, T, 6], format: 'r32uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: table }, data, { offset: 0, bytesPerRow: T * 4, rowsPerImage: T }, [T, T, 6]);
    const atlas = device.createTexture({ label: 'stored detail pages', size: [perRow * S, rows * S], format: 'r32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    for (let k = 0; k < pages; k++) {
        device.queue.writeTexture({ texture: atlas, origin: [(k % perRow) * S, Math.floor(k / perRow) * S] }, data,
            { offset: tableBytes + k * S * S * 4, bytesPerRow: S * 4, rowsPerImage: S }, [S, S]);
    }
    return { atlas, table, byteLength: data.byteLength, metadata: { ...metadata, apron, perRow } };
}

export async function loadPlanetCutPreview(device, generator, mode = 1) {
    if (mode === PLANET_CUT_ORACLE) return loadOracleAtlas(device, generator);
    const path = new URL('../../../valley_lab/gallery/cascade/cuts.json', import.meta.url);
    const metaResponse = await fetch(path);
    if (!metaResponse.ok) throw new Error('The planet cut preview has no atlas manifest.');
    const metadata = await metaResponse.json();
    const { radius, seed, span, scale, maxCutM } = metadata;
    if (radius !== generator.planetConfig.radius || seed !== generator.seed || scale !== 16 || maxCutM !== 96
        || !Number.isInteger(span) || span < 2 || span > device.limits.maxTextureDimension2D) {
        throw new Error('The planet cut atlas belongs to a different world or format.');
    }
    return fetchAtlas(device, new URL('cuts.bin.gz', path), span, 'Planet drainage comparison atlas');
}
