import { prepareCatchments, prepareInput, refineStations, SOURCE_FLOATS } from './guide.js';

export const FINE_SPACING = 8;
export const FINE_SIZE = 769;
export const DISPLAY_SIZE = 513;
export const COARSE_SPACING = 32;
export const COARSE_SIZE = 641;

async function sampleGrid(sampler, site, size, spacing) {
    const directions = sampler.prepare(site, size, spacing);
    const samples = new Float32Array(size ** 2 * SOURCE_FLOATS);
    for (let i = 0; i < size ** 2; i += 65536) {
        const end = Math.min(size ** 2, i + 65536);
        samples.set(await sampler.read(directions.subarray(i * 4, end * 4)), i * SOURCE_FLOATS);
    }
    return { samples, size, spacing, seaLevel: sampler.seaLevel };
}

export async function createStudy(sampler, site, progress = () => {},
    { rounds = 0, stride = 2, soft = true, fitBanks = false, refine = false, irregular = false } = {}) {
    const start = performance.now();
    progress('Sampling a 20.48 km catchment domain');
    const coarse = await sampleGrid(sampler, site, COARSE_SIZE, COARSE_SPACING);
    const afterCoarse = performance.now();
    progress('Routing upstream flow over the regional terrain');
    const routed = prepareCatchments(coarse, stride, { rounds, fitBanks, irregular });
    const afterRoute = performance.now();
    progress('Sampling the 8 m terrain and lake cells');
    const fine = await sampleGrid(sampler, site, FINE_SIZE, FINE_SPACING);
    const afterFine = performance.now();
    progress('Projecting reach positions into the fine grid');
    const flow = refine ? refineStations(routed, fine) : routed;
    const refined = performance.now();
    const input = prepareInput(fine, flow, { soft });
    const bounds = (FINE_SIZE - DISPLAY_SIZE) / 2;
    return {
        input, flow, coarse, fine, site, size: FINE_SIZE, spacing: FINE_SPACING, seaLevel: sampler.seaLevel,
        biome: sampler.biome, halo: bounds,
        times: { coarseSampleMs: afterCoarse - start, routeMs: afterRoute - afterCoarse,
            fineSampleMs: afterFine - afterRoute, prepareMs: input.prepMs, refineMs: refined - afterFine },
    };
}
