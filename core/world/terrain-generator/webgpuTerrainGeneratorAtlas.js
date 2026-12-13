import { gpuFormatIsFilterable, Texture, TextureFilter } from '../../renderer/resources/texture.js';
import { Logger } from '../../../shared/Logger.js';
import {
    compareSplatOutputs,
    emulateSplatOutputFromPaddedTile,
    formatCategorySummary,
    formatPairSummary,
    formatRGBA8PixelSummary,
    summarizeRGBA8Pixels,
    summarizeSplatData,
    summarizeTileCategoryHistogram
} from './webgpuTerrainGeneratorDebugUtils.js';

const SPLAT_STEP_PREFIX = '[TerrainStep] [SplatStep]';

export function installWebGPUTerrainGeneratorAtlasMethods(WebGPUTerrainGenerator) {
    Object.defineProperties(
        WebGPUTerrainGenerator.prototype,
        Object.getOwnPropertyDescriptors({

        async _debugAnalyzeQuadtreeSplatPass(
                splatPass,
                paddedTileGpuTex,
                innerSize,
                paddedSize,
                padding,
                chunkCoordX,
                chunkCoordY,
                chunkGridSize,
                face,
                splatPrimePattern = null,
                debugProbeTextures = null,
                validationError = null
            ) {
                if (this._quadtreeSplatDiagCount === undefined) {
                    this._quadtreeSplatDiagCount = 0;
                }
                if (this._quadtreeSplatDiagCount >= 3) {
                    return;
                }
                this._quadtreeSplatDiagCount++;

                const sourceTile = await this._readTileTextureBytes(
                    splatPass.tileTex,
                    splatPass.tileFormat || 'r8unorm',
                    0,
                    0,
                    innerSize,
                    innerSize
                );
                const paddedTileRaw = await this.readTextureWindowRGBA8Unorm(
                    paddedTileGpuTex,
                    0,
                    0,
                    paddedSize,
                    paddedSize
                );
                const splatData = await this.readTextureWindowRGBA8Unorm(
                    splatPass.splatTex,
                    0,
                    0,
                    innerSize,
                    innerSize
                );

                let mismatchCount = 0;
                const mismatchSamples = [];
                const paddedInnerTile = new Uint8Array(innerSize * innerSize);
                for (let y = 0; y < innerSize; y++) {
                    for (let x = 0; x < innerSize; x++) {
                        const srcIdx = y * innerSize + x;
                        const padIdx = ((y + padding) * paddedSize + (x + padding)) * 4;
                        const paddedValue = paddedTileRaw[padIdx];
                        paddedInnerTile[srcIdx] = paddedValue;
                        if (paddedValue !== sourceTile[srcIdx]) {
                            mismatchCount++;
                            if (mismatchSamples.length < 6) {
                                mismatchSamples.push(
                                    `(${x},${y}) src=${sourceTile[srcIdx]} pad=${paddedValue}`
                                );
                            }
                        }
                    }
                }

                const sourceCategories = summarizeTileCategoryHistogram(sourceTile, this.tileCategories);
                const paddedCategories = summarizeTileCategoryHistogram(paddedInnerTile, this.tileCategories);
                const splatSummary = summarizeSplatData(splatData, innerSize);
                const emulatedSplatData = emulateSplatOutputFromPaddedTile(
                    paddedTileRaw,
                    paddedSize,
                    innerSize,
                    padding,
                    this.splatKernelSize,
                    this.tileCategories
                );
                const emulatedSummary = summarizeSplatData(emulatedSplatData, innerSize);
                const compareSummary = compareSplatOutputs(
                    splatData,
                    emulatedSplatData,
                    innerSize,
                    splatPrimePattern
                );
                let constantWriteProbeSummary = null;
                let tileEchoProbeSummary = null;
                let categoryEchoProbeSummary = null;
                if (debugProbeTextures) {
                    const constantWriteBytes = await this.readTextureWindowRGBA8Unorm(
                        debugProbeTextures.constantWrite,
                        0,
                        0,
                        innerSize,
                        innerSize
                    );
                    const tileEchoBytes = await this.readTextureWindowRGBA8Unorm(
                        debugProbeTextures.tileEcho,
                        0,
                        0,
                        innerSize,
                        innerSize
                    );
                    const categoryEchoBytes = await this.readTextureWindowRGBA8Unorm(
                        debugProbeTextures.categoryEcho,
                        0,
                        0,
                        innerSize,
                        innerSize
                    );
                    constantWriteProbeSummary = summarizeRGBA8Pixels(constantWriteBytes);
                    tileEchoProbeSummary = summarizeRGBA8Pixels(tileEchoBytes);
                    categoryEchoProbeSummary = summarizeRGBA8Pixels(categoryEchoBytes);
                }

                Logger.info(
                    `${SPLAT_STEP_PREFIX} [SplatDebug] Quadtree tile f${face} d≈${Math.round(Math.log2(Math.max(chunkGridSize, 1)))} ` +
                    `coord=(${chunkCoordX},${chunkCoordY}) inner=${innerSize} padded=${paddedSize} padding=${padding}`
                );
                Logger.info(
                    `${SPLAT_STEP_PREFIX} [SplatDebug]   source categories: ${formatCategorySummary(sourceCategories)}`
                );
                Logger.info(
                    `${SPLAT_STEP_PREFIX} [SplatDebug]   padded-inner categories: ${formatCategorySummary(paddedCategories)}`
                );
                Logger.info(
                    `${SPLAT_STEP_PREFIX} [SplatDebug]   padded-inner mismatches=${mismatchCount}/${innerSize * innerSize}` +
                    `${mismatchSamples.length ? ` samples=${mismatchSamples.join(' ; ')}` : ''}`
                );
                Logger.info(
                    `${SPLAT_STEP_PREFIX} [SplatDebug]   splat pairs: ${formatPairSummary(splatSummary.topPairs)} ` +
                    `boundary=${splatSummary.boundaryPct.toFixed(1)}% ` +
                    `stable4=${splatSummary.stable4Pct.toFixed(1)}% ` +
                    `weight=[${splatSummary.weightMin.toFixed(3)}, ${splatSummary.weightMax.toFixed(3)}] ` +
                    `avg=${splatSummary.weightMean.toFixed(3)}`
                );
                Logger.info(
                    `${SPLAT_STEP_PREFIX} [SplatDebug]   emulated pairs: ${formatPairSummary(emulatedSummary.topPairs)} ` +
                    `boundary=${emulatedSummary.boundaryPct.toFixed(1)}% ` +
                    `stable4=${emulatedSummary.stable4Pct.toFixed(1)}% ` +
                    `weight=[${emulatedSummary.weightMin.toFixed(3)}, ${emulatedSummary.weightMax.toFixed(3)}] ` +
                    `avg=${emulatedSummary.weightMean.toFixed(3)}`
                );
                Logger.info(
                    `${SPLAT_STEP_PREFIX} [SplatDebug]   compare: sentinel=${compareSummary.sentinelCount}/${compareSummary.totalPixels} ` +
                    `zero=${compareSummary.zeroCount}/${compareSummary.totalPixels} ` +
                    `fallback=${compareSummary.fallbackCount}/${compareSummary.totalPixels} ` +
                    `mismatch=${compareSummary.mismatchCount}/${compareSummary.totalPixels}` +
                    `${compareSummary.samples.length ? ` samples=${compareSummary.samples.join(' ; ')}` : ''}`
                );
                if (constantWriteProbeSummary) {
                    Logger.info(
                        `${SPLAT_STEP_PREFIX} [SplatDebug]   probe constant: ${formatRGBA8PixelSummary(constantWriteProbeSummary)}`
                    );
                }
                if (tileEchoProbeSummary) {
                    Logger.info(
                        `${SPLAT_STEP_PREFIX} [SplatDebug]   probe tile-echo: ${formatRGBA8PixelSummary(tileEchoProbeSummary)}`
                    );
                }
                if (categoryEchoProbeSummary) {
                    Logger.info(
                        `${SPLAT_STEP_PREFIX} [SplatDebug]   probe category-echo: ${formatRGBA8PixelSummary(categoryEchoProbeSummary)}`
                    );
                }
                if (validationError) {
                    Logger.warn(
                        `${SPLAT_STEP_PREFIX} [SplatDebug]   validation error: ${validationError.message || validationError}`
                    );
                }
            },

        async readTextureSubregion(gpuTex, offsetX, offsetY, width, height, textureWidth) {
                const textureHeight = textureWidth; 
                // RGBA32F = 16 bytes per pixel
                const bytesPerRow = textureWidth * 16;
                const alignedBytesPerRow = Math.ceil(bytesPerRow / 256) * 256;
                const bufferSize = alignedBytesPerRow * textureHeight;
                
                const readBuffer = this.device.createBuffer({
                    size: bufferSize,
                    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
                });
                
                const encoder = this.device.createCommandEncoder();
                encoder.copyTextureToBuffer(
                    { texture: gpuTex },
                    { buffer: readBuffer, bytesPerRow: alignedBytesPerRow },
                    { width: textureWidth, height: textureHeight, depthOrArrayLayers: 1 }
                );
                this.device.queue.submit([encoder.finish()]);
                
                await readBuffer.mapAsync(GPUMapMode.READ);
                const fullData = new Float32Array(readBuffer.getMappedRange());
                const subregion = new Float32Array(width * height * 4);
                
                for (let y = 0; y < height; y++) {
                    const srcRow = offsetY + y;
                    const srcRowOffset = (srcRow * alignedBytesPerRow) / 4; 
                    for (let x = 0; x < width; x++) {
                        const srcIdx = srcRowOffset + (offsetX + x) * 4;
                        const dstIdx = (y * width + x) * 4;
                        subregion.set(fullData.subarray(srcIdx, srcIdx + 4), dstIdx);
                    }
                }
                
                readBuffer.unmap();
                readBuffer.destroy();
                return subregion;
            },

        async readTextureWindowR8Unorm(gpuTex, offsetX, offsetY, width, height) {
                const bytesPerPixel = 1;
                const rowStride = Math.ceil(width * bytesPerPixel / 256) * 256;
                const bufferSize = rowStride * height;
                const readBuffer = this.device.createBuffer({
                    size: bufferSize,
                    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
                });

                const encoder = this.device.createCommandEncoder();
                encoder.copyTextureToBuffer(
                    { texture: gpuTex, origin: { x: offsetX, y: offsetY, z: 0 } },
                    { buffer: readBuffer, bytesPerRow: rowStride, rowsPerImage: height },
                    { width, height, depthOrArrayLayers: 1 }
                );
                this.device.queue.submit([encoder.finish()]);

                await readBuffer.mapAsync(GPUMapMode.READ);
                const mapped = new Uint8Array(readBuffer.getMappedRange());
                const result = new Uint8Array(width * height);

                for (let y = 0; y < height; y++) {
                    const srcRowOffset = y * rowStride;
                    const dstRowOffset = y * width;
                    result.set(mapped.subarray(srcRowOffset, srcRowOffset + width), dstRowOffset);
                }

                readBuffer.unmap();
                readBuffer.destroy();
                return result;
            },

        async readTextureWindowRGBA8Unorm(gpuTex, offsetX, offsetY, width, height) {
                const bytesPerPixel = 4;
                const rowStride = Math.ceil(width * bytesPerPixel / 256) * 256;
                const bufferSize = rowStride * height;
                const readBuffer = this.device.createBuffer({
                    size: bufferSize,
                    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
                });

                const encoder = this.device.createCommandEncoder();
                encoder.copyTextureToBuffer(
                    { texture: gpuTex, origin: { x: offsetX, y: offsetY, z: 0 } },
                    { buffer: readBuffer, bytesPerRow: rowStride, rowsPerImage: height },
                    { width, height, depthOrArrayLayers: 1 }
                );
                this.device.queue.submit([encoder.finish()]);

                await readBuffer.mapAsync(GPUMapMode.READ);
                const mapped = new Uint8Array(readBuffer.getMappedRange());
                const result = new Uint8Array(width * height * 4);

                for (let y = 0; y < height; y++) {
                    const srcRowOffset = y * rowStride;
                    const dstRowOffset = y * width * 4;
                    result.set(
                        mapped.subarray(srcRowOffset, srcRowOffset + width * 4),
                        dstRowOffset
                    );
                }

                readBuffer.unmap();
                readBuffer.destroy();
                return result;
            },

        async _readTileTextureBytes(gpuTex, format, offsetX, offsetY, width, height) {
                if ((format || 'r8unorm') === 'rgba8unorm') {
                    const rgba = await this.readTextureWindowRGBA8Unorm(
                        gpuTex,
                        offsetX,
                        offsetY,
                        width,
                        height
                    );
                    const result = new Uint8Array(width * height);
                    for (let i = 0; i < result.length; i++) {
                        result[i] = rgba[i * 4];
                    }
                    return result;
                }
                return this.readTextureWindowR8Unorm(gpuTex, offsetX, offsetY, width, height);
            },

        _fillTextureRGBA8Unorm(gpuTex, width, height, rgba) {
                const bytesPerPixel = 4;
                const rowStride = Math.ceil((width * bytesPerPixel) / 256) * 256;
                const bufferSize = rowStride * height;
                const upload = new Uint8Array(bufferSize);
                const r = rgba?.[0] ?? 0;
                const g = rgba?.[1] ?? 0;
                const b = rgba?.[2] ?? 0;
                const a = rgba?.[3] ?? 0;

                for (let y = 0; y < height; y++) {
                    const rowOffset = y * rowStride;
                    for (let x = 0; x < width; x++) {
                        const i = rowOffset + x * 4;
                        upload[i] = r;
                        upload[i + 1] = g;
                        upload[i + 2] = b;
                        upload[i + 3] = a;
                    }
                }

                this.device.queue.writeTexture(
                    { texture: gpuTex },
                    upload,
                    { offset: 0, bytesPerRow: rowStride, rowsPerImage: height },
                    { width, height, depthOrArrayLayers: 1 }
                );
            },

        wrapGPUTexture(gpuTex, w, h, formatOverride = 'rgba32float', useNearest = false) {
                const fmt = this._mapTextureFormat(formatOverride);
                const filterable = gpuFormatIsFilterable(formatOverride);
                // Caller's useNearest intent wins, but we also demote to nearest
                // if the format isn't hardware-filterable.
                const effectiveNearest = useNearest || !filterable;
                const filter = effectiveNearest ? TextureFilter.NEAREST : TextureFilter.LINEAR;
                const t = new Texture({
                    width: w, height: h,
                    format: fmt,
                    minFilter: filter,
                    magFilter: filter
                });
                t._gpuTexture = { texture: gpuTex, view: gpuTex.createView(), format: formatOverride };
                t._needsUpload = false;
                t._isGPUOnly = true;
                t._gpuFormat = formatOverride;
                t._isFilterable = filterable;
                return t;
            }
        })
    );
}
