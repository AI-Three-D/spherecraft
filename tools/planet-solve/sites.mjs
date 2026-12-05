// Zoomed maps of the top solve around the valley-lab sites, rivers drawn as
// lines from each cell to its receiver, plus the rivers that cross the lab's
// 8.192 km domain (inflow for the local levels).
//   node tools/planet-solve/sites.mjs SAMPLE_DIR N RUN_DIR [WIDTH_KM=60]
import { readFileSync, writeFileSync } from 'node:fs';
import { cellDir, dirToCell } from '../../core/world/hydrology/waterGraph.js';
import { png } from '../../docs/erosion_review/scripts/png.mjs';

const [sdir, Ns, run, wk = '60'] = process.argv.slice(2);
const N = +Ns, WKM = +wk * 1000, PX = 720, DOMAIN = 8192;
const meta = JSON.parse(readFileSync(`${sdir}/planet-${N}.json`, 'utf8'));
const raw = new Float32Array(readFileSync(`${sdir}/planet-${N}.f32`).buffer.slice(0));
const f32 = f => new Float32Array(readFileSync(`${run}/${f}`).buffer.slice(0));
const h = f32('height.f32'), Q = f32('discharge.f32'), A = f32('catchment.f32');
const recv = new Int32Array(readFileSync(`${run}/receiver.i32`).buffer.slice(0));
const river = new Uint8Array(readFileSync(`${run}/river.u8`));
const basin = new Int32Array(readFileSync(`${run}/basin.i32`).buffer.slice(0));
const lakes = JSON.parse(readFileSync(`${run}/lakes.json`, 'utf8'));
const R = meta.radius, sea = meta.seaLevel;
const sites = JSON.parse(readFileSync('valley_lab/sites.json', 'utf8'));
const list = Array.isArray(sites) ? sites : sites.sites ?? Object.values(sites);
const report = [];
for (const site of list) {
    const a = site.lat * Math.PI / 180, b = site.lon * Math.PI / 180;
    const C = [Math.cos(a) * Math.cos(b), Math.sin(a), Math.cos(a) * Math.sin(b)];
    const E = [-Math.sin(b), 0, Math.cos(b)];
    const Nn = [-Math.sin(a) * Math.cos(b), Math.cos(a), -Math.sin(a) * Math.sin(b)];
    const toDir = (x, y) => { const d = C.map((c, k) => c + (E[k] * x + Nn[k] * y) / R); const l = Math.hypot(...d); return d.map(v => v / l); };
    const toXY = d => { const dot = d[0] * C[0] + d[1] * C[1] + d[2] * C[2]; return [R * (d[0] * E[0] + d[1] * E[1] + d[2] * E[2]) / dot, R * (d[0] * Nn[0] + d[1] * Nn[1] + d[2] * Nn[2]) / dot]; };
    const px = x => (x / WKM + 0.5) * PX, py = y => (0.5 - y / WKM) * PX;
    const rgb = new Float32Array(PX * PX * 3);
    // Bilinear-ish height from the nearest cells for a smooth shade (cell-centre grid).
    const H = new Float32Array(PX * PX);
    const cellOf = new Int32Array(PX * PX);
    for (let y = 0; y < PX; y++) for (let x = 0; x < PX; x++) {
        const d = toDir((x + 0.5) / PX * WKM - WKM / 2, WKM / 2 - (y + 0.5) / PX * WKM);
        const c = dirToCell(d, N); cellOf[y * PX + x] = c; H[y * PX + x] = h[c];
    }
    // Smooth the blocky cell field over one cell for shading.
    const cellPx = PX * (Math.PI / 2 * R / N) / WKM;
    const blur = Math.max(1, Math.round(cellPx * 0.6));
    const Hs = new Float32Array(PX * PX);
    for (let y = 0; y < PX; y++) for (let x = 0; x < PX; x++) {
        let s = 0, k = 0;
        for (let v = -blur; v <= blur; v += Math.max(1, blur >> 1)) for (let u = -blur; u <= blur; u += Math.max(1, blur >> 1)) {
            const X = Math.min(PX - 1, Math.max(0, x + u)), Y = Math.min(PX - 1, Math.max(0, y + v)); s += H[Y * PX + X]; k++;
        }
        Hs[y * PX + x] = s / k;
    }
        for (let y = 0; y < PX; y++) for (let x = 0; x < PX; x++) {
        const i = y * PX + x, c = cellOf[i];
        const X1 = Math.min(PX - 1, x + 1), Y1 = Math.min(PX - 1, y + 1);
        const sp = WKM / PX;
        const dx = (Hs[y * PX + X1] - Hs[i]) / sp, dy = (Hs[Y1 * PX + x] - Hs[i]) / sp;
        const s = Math.max(0, Math.min(1, 0.6 - 4 * (dx * 0.7 - dy * 0.7)));
        let col;
        if (h[c] <= sea) col = [40, 70, 105];
        else {
            const hum = raw[c * 4 + 2], tc = raw[c * 4 + 1];
            const arid = Math.min(1, Math.max(0, (0.45 - hum) / 0.25)), cold = Math.min(1, Math.max(0, (-4 - tc) / 10));
            col = [128, 142, 104].map((v, k) => v * (1 - arid) + [196, 170, 120][k] * arid).map((v, k) => v * (1 - cold) + [228, 232, 236][k] * cold);
            col = col.map(v => v * (0.55 + 0.6 * s));
        }
        rgb.set(col, i * 3);
    }
    const water = new Uint8Array(readFileSync(`${run}/water.u8`));
    for (let i = 0; i < PX * PX; i++) {
        const w = water[cellOf[i]];
        if (w) rgb.set(w === 1 ? [50, 105, 170] : w === 2 ? [70, 160, 150] : [235, 228, 205], i * 3);
    }
    // Rivers as lines.
    const stamp = (x, y, r, col) => {
        for (let v = Math.floor(y - r); v <= Math.ceil(y + r); v++) for (let u = Math.floor(x - r); u <= Math.ceil(x + r); u++) {
            if (u < 0 || v < 0 || u >= PX || v >= PX || (u - x) ** 2 + (v - y) ** 2 > r * r) continue;
            rgb.set(col, (v * PX + u) * 3);
        }
    };
    const crossings = [];
    const half = DOMAIN / 2;
    const inside = (x, y) => Math.abs(x) <= half && Math.abs(y) <= half;
    for (let c = 0; c < h.length; c++) {
        if (!river[c]) continue;
        const d = cellDir(c, N);
        const dot = d[0] * C[0] + d[1] * C[1] + d[2] * C[2];
        if (dot < Math.cos(WKM / R)) continue;
        const to = recv[c];
        if (to < 0) continue;
        const [x0, y0] = toXY(d), [x1, y1] = toXY(cellDir(to, N));
        const q = Q[c] / 3.15576e7;
        const width = river[c] === 2 ? 0.8 + 0.9 * Math.log10(1 + q) * 2 : 0.8;
        const col = river[c] === 2 ? [35, 95, 185] : [150, 95, 50];
        const steps = Math.ceil(Math.hypot(px(x1) - px(x0), py(y1) - py(y0)));
        for (let s = 0; s <= steps; s++) { const t = s / Math.max(1, steps); stamp(px(x0 + (x1 - x0) * t), py(y0 + (y1 - y0) * t), width, col); }
        if (!inside(x0, y0) && inside(x1, y1)) crossings.push({ entersAt: [Math.round(x1), Math.round(y1)], dischargeM3s: +q.toFixed(3), catchmentKm2: Math.round(A[c] / 1e6), perennial: river[c] === 2 });
    }
    // Lab domain outline.
    for (let t = -half; t <= half; t += WKM / PX / 2) for (const [x, y] of [[t, -half], [t, half], [-half, t], [half, t]]) stamp(px(x), py(y), 1.6, [230, 40, 40]);
    const out = new Uint8Array(PX * PX * 3);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(0, Math.min(255, rgb[i]));
    png(`${run}/site-${site.id}.png`, PX, PX, out);
    const c0 = dirToCell(C, N);
    report.push({ site: site.id, tempC: +raw[c0 * 4 + 1].toFixed(1), humidity: +raw[c0 * 4 + 2].toFixed(2), riversEnteringDomain: crossings });
}
writeFileSync(`${run}/sites.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.map(r => ({ site: r.site, tempC: r.tempC, humidity: r.humidity, inflows: r.riversEnteringDomain.map(c => `${c.dischargeM3s} m3/s ${c.catchmentKm2} km2${c.perennial ? '' : ' dry'}`) })), null, 1));
