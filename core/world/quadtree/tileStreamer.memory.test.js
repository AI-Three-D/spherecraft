import { expect, it } from 'vitest';
import { TileStreamer } from './tileStreamer.js';

it('counts all normal-map mip levels when clamping pool capacity', () => {
    const streamer = new TileStreamer({ limits: { maxTextureArrayLayers: 2048 } }, null, {}, {
        tileTextureSize: 128, tilePoolSize: 1024, maxPoolBytes: 16 * 1024 * 1024,
        requiredTypes: ['normal'], textureFormats: { normal: 'rgba8unorm' }, enableSplat: false,
    });
    const bytesPerLayer = [128, 64, 32, 16, 8, 4, 2, 1].reduce((n, size) => n + size * size * 4, 0);
    expect(streamer.tilePoolSize).toBe(Math.floor(16 * 1024 * 1024 / bytesPerLayer));
});
