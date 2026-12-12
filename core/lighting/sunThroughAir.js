// The sun's light where it reaches a point after crossing the air: the same transmittance the clouds light themselves
// by (volumetricClouds/shaders/cloudLuts.wgsl.js: the medium's extinction along the path to the sun, with the extra
// "sunset depth" for a low sun that makes up for a planet's scaled-down atmosphere, and the clouds' brightness
// recovery), so the ground, trees, grass and water stand in the light the clouds do: a low sun warm and reddish, its
// colour deepening toward the horizon. No dependencies (it runs on the main thread once a frame).

const LUM = [0.2126, 0.7152, 0.0722];

/**
 * planet: { radiusKm, atmosphereHeightKm, atmosphere: { rayleighPerKm[3], rayleighScaleHeightKm, mieExtinctionPerKm,
 * mieScaleHeightKm, ozonePerKm[3], ozonePeakKm, ozoneHalfWidthKm } } (the clouds' planet, VolumetricCloudsModule).
 * altitudeKm: of the lit point over the planet's radius; mu: cos of the sun's zenith angle there. sunsetDepth: the
 * clouds' setting (1 physical). Returns [r, g, b], 1 for no air.
 */
export function sunThroughAir(planet, altitudeKm, mu, sunsetDepth = 1, steps = 48) {
    const a = planet?.atmosphere;
    if (!a || !(planet.radiusKm > 0)) return [1, 1, 1];
    const R = planet.radiusKm, Rt = R + planet.atmosphereHeightKm;
    const r = R + Math.max(0, altitudeKm);
    if (r >= Rt) return [1, 1, 1];
    const m = Math.max(-1, Math.min(1, mu));
    // Below the horizon (the planet in the way): no direct sun.
    const sinH = R / r, muHorizon = -Math.sqrt(Math.max(0, 1 - sinH * sinH));
    if (m < muHorizon) return [0, 0, 0];
    const disc = r * r * (m * m - 1) + Rt * Rt;
    const d = Math.max(0, -r * m + Math.sqrt(Math.max(0, disc)));
    const dt = d / steps;
    const od = [0, 0, 0];
    for (let i = 0; i < steps; i++) {
        const t = (i + 0.5) * dt;
        const h = Math.max(0, Math.sqrt(r * r + t * t + 2 * r * m * t) - R);
        const rd = Math.exp(-h / a.rayleighScaleHeightKm), md = Math.exp(-h / a.mieScaleHeightKm);
        const oz = Math.max(0, 1 - Math.abs(h - a.ozonePeakKm) / a.ozoneHalfWidthKm);
        for (let c = 0; c < 3; c++) od[c] += (a.rayleighPerKm[c] * rd + a.mieExtinctionPerKm * md + a.ozonePerKm[c] * oz) * dt;
    }
    const physical = od.map(x => Math.exp(-x));
    // The clouds' sunset depth: extra depth for a low sun only (from about 12 degrees up unchanged).
    const k = sunsetDepth > 0 ? sunsetDepth : 1;
    const lowSun = 1 - smoothstep(0, 0.2, m);
    const scale = 1 + (k - 1) * lowSun;
    let light = od.map(x => Math.exp(-x * scale));
    if (scale > 1.001) {
        const lp = physical.reduce((s, x, c) => s + x * LUM[c], 0), lt = light.reduce((s, x, c) => s + x * LUM[c], 0);
        const gain = Math.pow(lp / Math.max(lt, 1e-6), 0.8);
        light = light.map(x => x * gain);
    }
    return light;
}

function smoothstep(e0, e1, x) {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
}

/**
 * The sky's light on level ground (irradiance per unit of the sun's illuminance outside the air, rgb): single scattering
 * of the same medium (Rayleigh and Mie, the clouds' cloudLuts.wgsl.js sky), over the upper hemisphere, cosine-weighted.
 * Tabulated by the sun's cos-zenith at the given height once (skyTable); skyLightAt reads it.
 */
export function skyIrradiance(planet, altitudeKm, mu, { dirs = 40, steps = 14, sunsetDepth = 1 } = {}) {
    const a = planet?.atmosphere;
    if (!a) return [0, 0, 0];
    const R = planet.radiusKm, Rt = R + planet.atmosphereHeightKm, r = R + Math.max(0, altitudeKm);
    const sun = [Math.sqrt(Math.max(0, 1 - mu * mu)), mu, 0];
    const g = a.mieG ?? 0.76;
    const E = [0, 0, 0];
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < dirs; i++) {
        // Cosine-weighted directions (Fibonacci on the disc, lifted): the mean radiance times pi is the irradiance.
        const s = (i + 0.5) / dirs, rad = Math.sqrt(s), phi = i * golden;
        const d = [rad * Math.cos(phi), Math.sqrt(Math.max(0, 1 - s)), rad * Math.sin(phi)];
        const disc = r * r * (d[1] * d[1] - 1) + Rt * Rt;
        const len = -r * d[1] + Math.sqrt(Math.max(0, disc));
        const dt = len / steps;
        const c = d[0] * sun[0] + d[1] * sun[1] + d[2] * sun[2];
        const pr = 0.0596831 * (1 + c * c);
        const pm = 0.0795775 * (1 - g * g) / Math.pow(Math.max(1 + g * g - 2 * g * c, 1e-4), 1.5);
        const tau = [0, 0, 0];
        for (let k = 0; k < steps; k++) {
            const t = (k + 0.5) * dt;
            const p = [d[0] * t, r + d[1] * t, d[2] * t];
            const pr2 = Math.hypot(...p);
            const h = pr2 - R;
            const rd = Math.exp(-h / a.rayleighScaleHeightKm), md = Math.exp(-h / a.mieScaleHeightKm);
            const muS = (p[0] * sun[0] + p[1] * sun[1] + p[2] * sun[2]) / pr2;
            const Ts = sunThroughAir(planet, h, muS, sunsetDepth, 16);
            for (let ch = 0; ch < 3; ch++) {
                const ext = a.rayleighPerKm[ch] * rd + a.mieExtinctionPerKm * md;
                const viewT = Math.exp(-(tau[ch] + 0.5 * ext * dt));
                E[ch] += viewT * Ts[ch] * (a.rayleighPerKm[ch] * rd * pr + (a.miePerKm ?? a.mieExtinctionPerKm) * md * pm) * dt;
                tau[ch] += ext * dt;
            }
        }
    }
    return E.map(x => x * Math.PI / dirs);
}

/** A table of skyIrradiance over the sun's cos-zenith from -0.15 to 1 (n entries) at one height. */
export function skyTable(planet, altitudeKm, n = 40, sunsetDepth = 1) {
    const mus = [], rgb = [];
    for (let i = 0; i < n; i++) { const mu = -0.15 + 1.15 * i / (n - 1); mus.push(mu); rgb.push(skyIrradiance(planet, altitudeKm, mu, { sunsetDepth })); }
    return { mus, rgb };
}
export function skyLightAt(table, mu) {
    const { mus, rgb } = table, n = mus.length;
    const x = Math.max(0, Math.min(n - 1, (mu - mus[0]) / (mus[n - 1] - mus[0]) * (n - 1)));
    const i = Math.min(n - 2, Math.floor(x)), f = x - i;
    return [0, 1, 2].map(c => rgb[i][c] * (1 - f) + rgb[i + 1][c] * f);
}

// Earth's air (the clouds' DEFAULT_CLOUD_ATMOSPHERE): a reference for how skylight changes with the sun's height.
const EARTH = Object.freeze({ radiusKm: 6360, atmosphereHeightKm: 100, atmosphere: { rayleighPerKm: [5.802e-3, 13.558e-3, 33.1e-3],
    rayleighScaleHeightKm: 8, miePerKm: 3.996e-3, mieExtinctionPerKm: 4.4e-3, mieScaleHeightKm: 1.2, mieG: 0.8,
    ozonePerKm: [0.65e-3, 1.881e-3, 0.085e-3], ozonePeakKm: 25, ozoneHalfWidthKm: 15 } });
let earthTable = null;
/**
 * The sky's light on the ground for a sun this high, against mid-day's (the sun 37 degrees up), as Earth's air gives it:
 * { level: its strength (1 at mid-day, about 0.5 with the sun 4 degrees up, 0.2 at the horizon, nothing past -6), tint:
 * its colour against mid-day's (rgb, luminance 1). A small planet's thin air barely changes its skylight with the sun's
 * height (its sky stays blue and as bright until the sun is gone), so the clouds' sunset depth and this ground light
 * take Earth's behaviour. Single scattering overstates the warmth (the zenith's blue, kept by ozone and multiple
 * scattering, keeps dusk shadows bluish): half the shift in colour, in log terms.
 */
export function skylightAtDusk(mu) {
    earthTable ??= skyTable(EARTH, 0.3, 48, 1);
    const L = v => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    const noon = skyLightAt(earthTable, 0.6), now = skyLightAt(earthTable, mu);
    const level = L(now) / Math.max(L(noon), 1e-9);
    const raw = now.map((x, c) => x / Math.max(noon[c], 1e-9) / Math.max(level, 1e-9));
    const half = raw.map(x => Math.sqrt(Math.max(x, 1e-6)));
    const l = L(half);
    return { level, tint: half.map(x => x / Math.max(l, 1e-6)) };
}
