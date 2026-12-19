// The CPU twin of noise.wgsl.js: the same hash and gradient noise, for shapes
// that the CPU has to follow (the landform's outline).

function hashU(x, y, z) {
    let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f);
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12; h = Math.imul(h, 0x297a2d39);
    return (h ^ (h >>> 15)) >>> 0;
}

function corner(x, y, z, fx, fy, fz) {
    const h = hashU(x, y, z);
    return ((h & 1023) / 511.5 - 1) * fx + (((h >>> 10) & 1023) / 511.5 - 1) * fy + (((h >>> 20) & 1023) / 511.5 - 1) * fz;
}

const fade = (f) => f * f * f * (f * (f * 6 - 15) + 10);
const mix = (a, b, t) => a + (b - a) * t;

/** Gradient noise, roughly -1..1, one feature per unit. */
export function noise3(x, y, z) {
    const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), fx = x - i, fy = y - j, fz = z - k, u = fade(fx), v = fade(fy);
    const plane = (c, gz) => mix(
        mix(corner(i, j, c, fx, fy, gz), corner(i + 1, j, c, fx - 1, fy, gz), u),
        mix(corner(i, j + 1, c, fx, fy - 1, gz), corner(i + 1, j + 1, c, fx - 1, fy - 1, gz), u), v);
    return 1.4 * mix(plane(k, fz), plane(k + 1, fz - 1), fade(fz));
}

export const smoothstep = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
