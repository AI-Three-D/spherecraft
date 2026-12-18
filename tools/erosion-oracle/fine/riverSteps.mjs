// Rapids and pools on a game export's rivers: each river's fall gathered into short steep rapids with calmer water
// between them, as a step-pool or riffle-pool channel has it.
//
//   node tools/erosion-oracle/fine/riverSteps.mjs SRC DST
//
// SRC: a game export (tools/erosion-oracle/game-data/SRC); DST: written new, its files linked from SRC but rivers.json,
// whose levels (levelM, field 3) this tool rewrites, and steps.json (a report).
//
// The solve's levels fall evenly along a reach: on a 2-3 % river a fall of a few centimetres a metre everywhere, a
// little turbulent water in short stretches (owner 2026-12-19: "I would just like to see at least some more
// whitewater"). Here, per river (not every river: STEP_SHARE of them, chosen by its id), a reach steeper than
// MIN_SLOPE is cut into segments each falling SEG_DROP_M (so a steeper river has more of them, closer together); a
// segment's first RAPID_SHARE of its length (RAPID_M, held) takes RAPID_FALL of its fall, the rest the remainder.
// Levels are never raised (the new level is the lesser of the two at every point, and a segment ends at the old level
// there): the water never stands over the banks the old levels made, and a river's ends (its lake, the river it joins)
// keep their levels. Where it is lowered (the head of each pool, at most (RAPID_FALL - share) of a segment's fall) the
// game cuts the channel that much deeper (riverField.js: the bed follows the level).
import { readFile, writeFile, mkdir, link, copyFile, readdir, stat } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RIVER_STEPS = Object.freeze({
    stepShare: 0.6,          // share of the rivers stepped (by id)
    minSlope: 0.004,         // reaches flatter than this (over windowM) keep their levels
    maxSlope: 0.08,          // and those steeper than this over a segment (whitewater already)
    windowM: 150,
    segDropM: [1.2, 2.2],    // a segment's fall, by the segment
    segM: [40, 260],         // its length held within these
    rapidM: [6, 18],         // a rapid's length
    rapidFall: [0.6, 0.85],  // share of a segment's fall the rapid takes, by the river
});

// A hash of integers to 0..1.
const hash = (a, b = 0) => {
    let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca77)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0; h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
    return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

/**
 * New levels for one river: levels (Float64Array, falling downstream), arc (m, the same length), wet (Uint8Array: 1
 * where the point lies in a lake's water, left alone), id (the river's, for its hashes). Returns { levels, rapids }.
 */
export function riverStepLevels(levels, arc, wet, id, o = RIVER_STEPS) {
    const n = levels.length, out = Float64Array.from(levels), rapids = [];
    if (n < 4 || hash(id, 1) >= o.stepShare) return { levels: out, rapids };
    const fall = o.rapidFall[0] + (o.rapidFall[1] - o.rapidFall[0]) * hash(id, 2);
    const at = (s) => {   // the old level at arc length s (linear)
        let k = 1;
        while (k < n - 1 && arc[k] < s) k++;
        const t = arc[k] > arc[k - 1] ? (s - arc[k - 1]) / (arc[k] - arc[k - 1]) : 0;
        return levels[k - 1] + (levels[k] - levels[k - 1]) * Math.min(1, Math.max(0, t));
    };
    const slopeAt = (s) => (at(Math.max(0, s - o.windowM / 2)) - at(Math.min(arc[n - 1], s + o.windowM / 2))) / Math.max(1, Math.min(arc[n - 1], s + o.windowM / 2) - Math.max(0, s - o.windowM / 2));
    let s = 0, seg = 0;
    while (s < arc[n - 1]) {
        const slope = slopeAt(s), drop = o.segDropM[0] + (o.segDropM[1] - o.segDropM[0]) * hash(id, 100 + seg);
        // the segment ends where the old level has fallen drop (never more: a steep step within a minimum length
        // lowered a pool's head by 16 m), within segM
        const Wa0 = at(s), end = Math.min(arc[n - 1], s + o.segM[1]);
        let b = Math.min(end, s + o.segM[0]);
        while (b < end && Wa0 - at(b) < drop) b = Math.min(end, b + 1);
        while (b > s + 1 && Wa0 - at(b) > drop) b -= 0.25;
        const D = Wa0 - at(b);
        // reaches steeper than maxSlope are whitewater already: left as they are
        if (slope >= o.minSlope && D / Math.max(b - s, 1) <= o.maxSlope && D > 0.3 && b - s >= o.segM[0] * 0.75) {
            const Lr = Math.min(o.rapidM[1], Math.max(o.rapidM[0], 0.12 * (b - s)));
            const Wa = at(s);
            let touched = false;
            for (let k = 0; k < n; k++) {
                if (arc[k] < s || arc[k] > b || wet[k]) continue;
                const t = arc[k] - s;
                const step = t < Lr ? fall * D * (t / Lr) * (t / Lr) * (3 - 2 * t / Lr) : fall * D + (1 - fall) * D * (t - Lr) / Math.max(b - s - Lr, 1e-3);
                const w = Wa - step;
                if (w < out[k]) { out[k] = w; touched = true; }
            }
            if (touched) rapids.push({ s: +s.toFixed(1), lengthM: +Lr.toFixed(1), dropM: +(fall * D).toFixed(2), slope: +(fall * D / Lr).toFixed(3) });
        }
        s = b; seg++;
    }
    // never rising downstream (each point no higher than the one before it)
    for (let k = 1; k < n; k++) out[k] = Math.min(out[k], out[k - 1]);
    return { levels: out, rapids };
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [srcName, dstName] = process.argv.slice(2);
    if (!srcName || !dstName || srcName === dstName) { console.error('usage: riverSteps.mjs SRC DST   (DST written new)'); process.exit(2); }
    const src = resolve(here, '../game-data', srcName), dst = resolve(here, '../game-data', dstName);
    const rv = JSON.parse(await readFile(join(src, 'rivers.json'), 'utf8'));
    if (rv.stride !== 8 || rv.fields?.[3] !== 'levelM' || rv.fields?.[7] !== 'inWater') throw new Error('unknown rivers format');
    if (rv.stepped) throw new Error(`${srcName} is stepped already`);
    const R = JSON.parse(await readFile(join(src, 'oracle.json'), 'utf8')).radius;
    const report = { rivers: 0, stepped: 0, rapids: 0, maxLowerM: 0, rapidSlopes: [] };
    rv.rivers.forEach((r, id) => {
        const b = Buffer.from(r.pts, 'base64'), p = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), n = p.length / 8;
        const levels = new Float64Array(n), arc = new Float64Array(n), wet = new Uint8Array(n);
        for (let k = 0; k < n; k++) {
            levels[k] = p[k * 8 + 3]; wet[k] = p[k * 8 + 7] > 0 ? 1 : 0;
            if (k) { const c = p[k * 8] * p[(k - 1) * 8] + p[k * 8 + 1] * p[(k - 1) * 8 + 1] + p[k * 8 + 2] * p[(k - 1) * 8 + 2]; arc[k] = arc[k - 1] + R * Math.acos(Math.min(1, c)); }
        }
        const { levels: out, rapids } = riverStepLevels(levels, arc, wet, id);
        report.rivers++;
        if (rapids.length) { report.stepped++; report.rapids += rapids.length; report.rapidSlopes.push(...rapids.map(x => x.slope)); }
        for (let k = 0; k < n; k++) { report.maxLowerM = Math.max(report.maxLowerM, levels[k] - out[k]); p[k * 8 + 3] = out[k]; }
        r.pts = Buffer.from(p.buffer).toString('base64');
    });
    await mkdir(dst, { recursive: true });
    for (const f of await readdir(src)) {
        if (['rivers.json', 'steps.json'].includes(f) || !(await stat(join(src, f))).isFile()) continue;
        const there = await stat(join(dst, f)).catch(() => null), from = await stat(join(src, f));
        if (there && there.ino === from.ino && there.dev === from.dev) continue;
        if (there) throw new Error(`${dstName}/${f} is not ${srcName}'s: remove ${dstName} first`);
        await link(join(src, f), join(dst, f)).catch(() => copyFile(join(src, f), join(dst, f)));
    }
    await writeFile(join(dst, 'rivers.json'), JSON.stringify({ ...rv, stepped: { from: srcName, by: 'tools/erosion-oracle/fine/riverSteps.mjs', ...RIVER_STEPS } }));
    const sl = report.rapidSlopes.sort((a, b) => a - b), q = f => sl.length ? sl[Math.floor(f * (sl.length - 1))] : null;
    const summary = { rivers: report.rivers, stepped: report.stepped, rapids: report.rapids, maxLowerM: +report.maxLowerM.toFixed(2), rapidSlope: { p10: q(0.1), p50: q(0.5), p90: q(0.9) } };
    await writeFile(join(dst, 'steps.json'), JSON.stringify(summary));
    console.log(JSON.stringify(summary));
}
