// wizard_game/planetScale.js
//
// The terrain's vertex spacing and the planet's radius, from the page's URL:
//   standalone.html?vertexSpacing=0.5               finer terrain on the same planet
//   standalone.html?vertexSpacing=0.5&planetRadius=262144   main's larger planet
// By default 1 m and 131,072 m: the planet the erosion oracle's exports (tools/erosion-oracle) are built for. An
// export is made for one radius (its oracle.json); on another the game does not load it, so a larger planet needs
// its own oracle. The vertex spacing is free: the oracle's ground is the same at any spacing.
//
// A chunk is CHUNK_SEGMENTS vertices across; a face of the cube is chunksPerFace chunks, and the radius is half a
// face's width (GameDataConfig: surfaceChunkSize * chunksPerFace * 0.5), so chunksPerFace = 2 R / (spacing * 128).
// The quadtree halves a face down to one chunk, so chunksPerFace is a power of two.

export const CHUNK_SEGMENTS = 128;
export const PLANET_SCALE_DEFAULTS = Object.freeze({ vertexSpacingMeters: 1, radiusMeters: 131072 });

const isPow2 = n => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;

/**
 * { vertexSpacingMeters, radiusMeters, chunkSizeMeters, chunksPerFace } from a URL query string (default: the
 * page's). A value that cannot make a whole power-of-two number of chunks to a face is refused with a warning, and
 * the default used in its place.
 */
export function planetScale(search = globalThis.location?.search ?? '') {
    const q = new URLSearchParams(search);
    const read = (name, fallback) => {
        if (!q.has(name)) return fallback;
        const v = Number(q.get(name));
        return Number.isFinite(v) && v > 0 ? v : (console.warn(`[planetScale] ${name}=${q.get(name)}: not a positive number`), fallback);
    };
    let vertexSpacingMeters = read('vertexSpacing', PLANET_SCALE_DEFAULTS.vertexSpacingMeters);
    let radiusMeters = read('planetRadius', PLANET_SCALE_DEFAULTS.radiusMeters);
    const chunks = (s, r) => 2 * r / (s * CHUNK_SEGMENTS);
    if (!isPow2(chunks(vertexSpacingMeters, radiusMeters))) {
        console.warn(`[planetScale] vertexSpacing=${vertexSpacingMeters}, planetRadius=${radiusMeters}: `
            + `${chunks(vertexSpacingMeters, radiusMeters)} chunks to a face, not a power of two; using the defaults`);
        ({ vertexSpacingMeters, radiusMeters } = PLANET_SCALE_DEFAULTS);
    }
    return { vertexSpacingMeters, radiusMeters, chunkSizeMeters: vertexSpacingMeters * CHUNK_SEGMENTS,
        chunksPerFace: chunks(vertexSpacingMeters, radiusMeters) };
}
