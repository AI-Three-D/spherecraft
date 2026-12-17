// core/world/shaders/webgpu/noiseLibraryJs.js
//
// The values of noiseLibrary.wgsl.js's 3D Perlin noise and its metric sphere fbm, in JavaScript, for tools that must
// see the same ground the shaders draw (the erosion oracle's export computes its water on the drawn ground:
// groundRelief.js). Same hash, gradients, fade, octave seeds and domain rotation; the shaders compute in f32, this in
// f64, so values agree to f32 rounding (noiseLibraryJs.test.js holds values the GPU gave).

const mix32 = h => {
    let x = h >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x7feb352d) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x846ca68b) >>> 0;
    return (x ^ (x >>> 16)) >>> 0;
};

/** hash3d of noiseLibrary.wgsl.js: the integer lattice point (x, y, z) and the seed, all i32. */
export function hash3d(x, y, z, seed) {
    return mix32(Math.imul(x, 0x9e3779b9) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(z, 0xc2b2ae35) ^ Math.imul(seed, 0x27d4eb2f));
}

const fade = t => t * t * t * (t * (t * 6 - 15) + 10);

// grad3: 16 directions, selected as the shader does.
function grad3(h, x, y, z) {
    const hh = h & 15;
    const u = hh < 8 ? x : y;
    const v = hh < 4 ? y : (hh === 12 || hh === 14 ? z : x);
    return ((hh & 1) === 0 ? u : -u) + ((hh & 2) === 0 ? v : -v);
}

const lerp = (a, b, t) => a + (b - a) * t;

/** perlin3D(p, seed) of noiseLibrary.wgsl.js. */
export function perlin3D(px, py, pz, seed) {
    const ix = Math.floor(px), iy = Math.floor(py), iz = Math.floor(pz);
    const fx = px - ix, fy = py - iy, fz = pz - iz;
    const ux = fade(fx), uy = fade(fy), uz = fade(fz);
    const g000 = grad3(hash3d(ix, iy, iz, seed), fx, fy, fz);
    const g100 = grad3(hash3d(ix + 1, iy, iz, seed), fx - 1, fy, fz);
    const g010 = grad3(hash3d(ix, iy + 1, iz, seed), fx, fy - 1, fz);
    const g110 = grad3(hash3d(ix + 1, iy + 1, iz, seed), fx - 1, fy - 1, fz);
    const g001 = grad3(hash3d(ix, iy, iz + 1, seed), fx, fy, fz - 1);
    const g101 = grad3(hash3d(ix + 1, iy, iz + 1, seed), fx - 1, fy, fz - 1);
    const g011 = grad3(hash3d(ix, iy + 1, iz + 1, seed), fx, fy - 1, fz - 1);
    const g111 = grad3(hash3d(ix + 1, iy + 1, iz + 1, seed), fx - 1, fy - 1, fz - 1);
    const y0 = lerp(lerp(g000, g100, ux), lerp(g010, g110, ux), uy);
    const y1 = lerp(lerp(g001, g101, ux), lerp(g011, g111, ux), uy);
    return lerp(y0, y1, uz);
}

/** fbm3D(p, octaves, seed, lacunarity, gain) of noiseLibrary.wgsl.js: normalized by the octaves' amplitudes. */
export function fbm3D(px, py, pz, octaves, seed, lacunarity, gain) {
    let value = 0, amp = 1, freq = 1, sumAmp = 0;
    for (let i = 0; i < octaves; i++) {
        value += perlin3D(px * freq, py * freq, pz * freq, seed + i) * amp;
        sumAmp += amp;
        amp *= gain;
        freq *= lacunarity;
    }
    return value / Math.max(sumAmp, 1e-6);
}

/**
 * fbmMetricSphere3D (and the value of fbmMetricSphere3D_d, fbmAuto_d on the sphere): the fbm at unit direction d of a
 * sphere of radius R (m), first wavelength scale x geologyScaleM (m).
 */
export function fbmMetricSphere3D(d, scale, geologyScaleM, R, octaves, seed, lacunarity, gain) {
    const r = Math.max(R, 1), w = Math.max(scale * geologyScaleM, 0.0001);
    const x = d[0] * r / w, y = d[1] * r / w, z = d[2] * r / w;
    // rotateDomain3: dot with the rows (0, .8, .6), (-.8, .36, -.48), (-.6, -.48, .64)
    return fbm3D(0.8 * y + 0.6 * z, -0.8 * x + 0.36 * y - 0.48 * z, -0.6 * x - 0.48 * y + 0.64 * z, octaves, seed, lacunarity, gain);
}
