// Debug-only displacement atlas exported by tools/planet-solve/cutAtlas.mjs.
export const PLANET_CUT_MODES = Object.freeze(['current terrain', 'coarse displacement', 'river profile', 'combined']);

export async function loadPlanetCutPreview(device, generator) {
    const path = new URL('../../../valley_lab/gallery/cascade/cuts.json', import.meta.url);
    const metaResponse = await fetch(path);
    if (!metaResponse.ok) throw new Error('The planet cut preview has no atlas manifest.');
    const metadata = await metaResponse.json();
    const { radius, seed, span, scale, maxCutM } = metadata;
    if (radius !== generator.planetConfig.radius || seed !== generator.seed || scale !== 16 || maxCutM !== 96
        || !Number.isInteger(span) || span < 2 || span > device.limits.maxTextureDimension2D) {
        throw new Error('The planet cut atlas belongs to a different world or format.');
    }
    const response = await fetch(new URL('cuts.bin.gz', path));
    if (!response.ok || !response.body) throw new Error('The planet cut atlas is unavailable.');
    const data = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    if (data.byteLength !== 6 * span ** 2 * 4) throw new Error('Invalid planet cut atlas extent.');
    const texture = device.createTexture({
        label: 'Planet drainage comparison atlas', size: [span, span, 6], format: 'rg16uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture }, data, { bytesPerRow: span * 4, rowsPerImage: span }, [span, span, 6]);
    return { texture, byteLength: data.byteLength };
}
