// core/world/terrain-generator/storedDetailCodec.js
//
// The stored level's page codec (tools/erosion-oracle/codec, docs/erosion_review/CODEC_2026-12-19.md).
// Lossless coding of one page of quantised detail (integers, P x P, row-major): MED (LOCO-I) prediction from the
// west / north / north-west neighbours inside the page, the prediction error coded by an adaptive range coder with
// 16 contexts of the local activity (|W - NW| + |N - NW| + |W - N|). Pages are independent: any page decodes alone,
// which is what a streamed page cache needs. Shared by the offline encoder (node) and the game's decoder (a worker).
//
//   encodePage(Int32Array q, P) -> Uint8Array;  decodePage(Uint8Array bytes, P) -> Int32Array

const TOP = 2 ** 24, NSYM = 34, ESC = NSYM - 1, MAXTOT = 1 << 16, CTX = 16;

class Model {
    constructor() { this.f = new Uint32Array(NSYM).fill(1); this.tot = NSYM; }
    cum(s) { let c = 0; for (let i = 0; i < s; i++) c += this.f[i]; return c; }
    update(s) {
        this.f[s] += 24; this.tot += 24;
        if (this.tot > MAXTOT) { this.tot = 0; for (let i = 0; i < NSYM; i++) { this.f[i] = (this.f[i] + 1) >>> 1; this.tot += this.f[i]; } }
    }
}

// LZMA-style range coder: low kept below 2^33 in a double, carries through a cached byte
class Enc {
    constructor() { this.low = 0; this.range = 0xFFFFFFFF; this.cache = 0; this.cacheSize = 1; this.out = []; }
    encode(cum, f, tot) {
        const r = Math.floor(this.range / tot);
        this.low += r * cum; this.range = r * f;
        while (this.range < TOP) { this.range = this.range * 256; this._shift(); }
    }
    _shift() {
        if (this.low < 0xFF000000 || this.low >= 2 ** 32) {
            const carry = this.low >= 2 ** 32 ? 1 : 0;
            let t = this.cache;
            do { this.out.push((t + carry) & 255); t = 255; } while (--this.cacheSize !== 0);
            this.cache = Math.floor((this.low % 2 ** 32) / TOP);
        }
        this.cacheSize++;
        this.low = (this.low % TOP) * 256;
    }
    bits(v, n) { for (let i = n - 1; i >= 0; i--) this.encode((v >>> i) & 1, 1, 2); }
    finish() { for (let i = 0; i < 5; i++) this._shift(); return Uint8Array.from(this.out); }
}

class Dec {
    constructor(b) { this.b = b; this.p = 0; this.range = 0xFFFFFFFF; this.code = 0; for (let i = 0; i < 5; i++) this.code = (this.code * 256 + this._byte()) % 2 ** 32; }
    _byte() { return this.p < this.b.length ? this.b[this.p++] : 0; }
    freq(tot) { this.r = Math.floor(this.range / tot); return Math.min(tot - 1, Math.floor(this.code / this.r)); }
    take(cum, f) {
        this.code -= cum * this.r; this.range = this.r * f;
        while (this.range < TOP) { this.range *= 256; this.code = this.code * 256 + this._byte(); }
    }
    bits(n) { let v = 0; for (let i = 0; i < n; i++) { const s = this.freq(2); this.take(s, 1); v = (v << 1) | s; } return v; }
}

function predict(q, P, x, y) {
    const k = y * P + x;
    const a = x > 0 ? q[k - 1] : (y > 0 ? q[k - P] : 0), b = y > 0 ? q[k - P] : a, c = x > 0 && y > 0 ? q[k - P - 1] : (y > 0 ? b : a);
    const mx = Math.max(a, b), mn = Math.min(a, b);
    const pred = c >= mx ? mn : c <= mn ? mx : a + b - c;
    const act = Math.abs(a - c) + Math.abs(b - c) + Math.abs(a - b);
    return [pred, Math.min(CTX - 1, Math.floor(Math.log2(1 + act)))];
}

export function encodePage(q, P) {
    const e = new Enc(), models = Array.from({ length: CTX }, () => new Model());
    for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
        const [pred, ctx] = predict(q, P, x, y), m = models[ctx];
        const d = q[y * P + x] - pred, u = d >= 0 ? 2 * d : -2 * d - 1;
        const s = Math.min(u, ESC);
        e.encode(m.cum(s), m.f[s], m.tot); m.update(s);
        if (s === ESC) { const v = u - ESC; let n = 0; while ((v + 1) >>> n > 1) n++; e.bits(n, 5); e.bits(v + 1 - (1 << n), n); }
    }
    return e.finish();
}

export function decodePage(bytes, P) {
    const d = new Dec(bytes), models = Array.from({ length: CTX }, () => new Model()), q = new Int32Array(P * P);
    for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
        // predict() inlined (no allocation per cell)
        const k = y * P + x;
        const a = x > 0 ? q[k - 1] : (y > 0 ? q[k - P] : 0), b = y > 0 ? q[k - P] : a, c = x > 0 && y > 0 ? q[k - P - 1] : (y > 0 ? b : a);
        const mx = a > b ? a : b, mn = a < b ? a : b;
        const pred = c >= mx ? mn : c <= mn ? mx : a + b - c;
        const act = Math.abs(a - c) + Math.abs(b - c) + Math.abs(a - b);
        const ctx = act === 0 ? 0 : Math.min(CTX - 1, 31 - Math.clz32(1 + act));
        const m = models[ctx], f = m.f;
        const t = d.freq(m.tot);
        let s = 0, cu = 0;
        while (cu + f[s] <= t) { cu += f[s]; s++; }
        d.take(cu, f[s]); m.update(s);
        let u = s;
        if (s === ESC) { const n = d.bits(5); u = ESC + (1 << n) - 1 + d.bits(n); }
        q[k] = pred + (u & 1 ? -((u + 1) >> 1) : u >> 1);
    }
    return q;
}
