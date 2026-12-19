// Real size and decode time of the page codec on dumped windows (dump_windows.py):
//   node pageRate.mjs DUMP_DIR OUT.json [P=64] [steps=0.5,1,2,4]
// Sea cells are zeroed before quantisation. Pages that are all sea cost a byte-free flag (not stored).
import { readFileSync, writeFileSync } from 'node:fs';
import { encodePage, decodePage } from '../../../core/world/terrain-generator/storedDetailCodec.js';
const [dir, out, Parg = '64', stepsArg = '0.5,1,2,4'] = process.argv.slice(2);
const P = Number(Parg), steps = stepsArg.split(',').map(Number);
const idx = JSON.parse(readFileSync(`${dir}/index.json`, 'utf8'));
const rows = [];
for (const w of idx) {
    const b = readFileSync(`${dir}/${w.key}.res.f32`), res = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
    const land = readFileSync(`${dir}/${w.key}.land.u8`), n = w.n;
    let nl = 0; for (const v of land) nl += v;
    const row = { name: w.name, land: nl / (n * n) };
    for (const s of steps) {
        let bytes = 0, ms = 0, pages = 0, se = 0, mx = 0;
        for (let py = 0; py + P <= n; py += P) for (let px = 0; px + P <= n; px += P) {
            const q = new Int32Array(P * P); let any = false;
            for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
                const k = (py + y) * n + px + x; if (land[k]) { any = true; q[y * P + x] = Math.round(res[k] / s); }
            }
            if (!any) continue;
            const enc = encodePage(q, P); bytes += enc.length + 2; pages++;   // + 2 bytes: the page's offset entry
            const t = performance.now(), dec = decodePage(enc, P); ms += performance.now() - t;
            for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
                const k = (py + y) * n + px + x; if (!land[k]) continue;
                if (dec[y * P + x] !== q[y * P + x]) throw new Error('decode mismatch');
                const e = dec[y * P + x] * s - res[k]; se += e * e; mx = Math.max(mx, Math.abs(e));
            }
        }
        row[`s${s}`] = { bits: bytes * 8 / nl, rms: Math.sqrt(se / nl), max: mx, decodeMsPerPage: ms / pages, pages };
    }
    rows.push(row);
    console.log(w.name, Object.entries(row).filter(([k]) => k[0] === 's').map(([k, v]) => `${k} ${v.bits.toFixed(2)}b ${v.rms.toFixed(2)}m ${v.decodeMsPerPage.toFixed(3)}ms`).join(' | '));
}
writeFileSync(out, JSON.stringify(rows, null, 1));
