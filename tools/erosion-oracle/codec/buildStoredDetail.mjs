// Codes quantised pages into an export's detail.bin (core/world/terrain-generator/storedDetailCache.js), from what
// build_stored.py leaves in a directory: meta.json, table.i32 (6 x T x T page indices, -1 none), pages.i32 (pages x S x S).
//   node buildStoredDetail.mjs IN_DIR EXPORT_DIR
import { readFileSync, writeFileSync } from 'node:fs';
import { encodePage } from '../../../core/world/terrain-generator/storedDetailCodec.js';

const [dir, out] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(`${dir}/meta.json`, 'utf8'));
const S = meta.P + 2 * meta.apron, T = meta.N / meta.P;
const tb = readFileSync(`${dir}/table.i32`), pb = readFileSync(`${dir}/pages.i32`);
const table = new Int32Array(tb.buffer, tb.byteOffset, tb.length / 4);
const pages = new Int32Array(pb.buffer, pb.byteOffset, pb.length / 4);
if (table.length !== 6 * T * T || pages.length !== meta.pages * S * S) throw new Error('page data does not match meta.json');
const codes = [], offsets = new Uint32Array(meta.pages + 1);
let total = 0;
for (let k = 0; k < meta.pages; k++) {
    const c = encodePage(pages.subarray(k * S * S, (k + 1) * S * S), S);
    codes.push(c);
    total += c.length;
    offsets[k + 1] = total;
}
const bin = new Uint8Array(table.byteLength + offsets.byteLength + total);
bin.set(new Uint8Array(table.buffer, table.byteOffset, table.byteLength), 0);
bin.set(new Uint8Array(offsets.buffer), table.byteLength);
let at = table.byteLength + offsets.byteLength;
for (const c of codes) { bin.set(c, at); at += c.length; }
writeFileSync(`${out}/detail.bin`, bin);
writeFileSync(`${out}/detail.json`, JSON.stringify({ ...meta, bytes: bin.length, built: new Date().toISOString() }, null, 1));
console.log(`detail.bin ${(bin.length / 1e6).toFixed(2)} MB, ${meta.pages} pages, ${(total * 8 / (meta.pages * meta.P * meta.P)).toFixed(2)} bits a cell`);
