import { describe, expect, it } from 'vitest';
import { encodePage, decodePage } from './storedDetailCodec.js';

describe('stored detail page codec', () => {
    it('decodes what it encodes, large jumps and all, and codes smooth ground in few bytes', () => {
        const P = 68;
        let seed = 7;
        const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
        for (let t = 0; t < 40; t++) {
            const q = new Int32Array(P * P);
            let v = 0;
            for (let i = 0; i < q.length; i++) {
                v += Math.round(rnd() * (t % 6) * 2);
                if (rnd() > 0.495) v += Math.round(rnd() * 4000);
                q[i] = v;
            }
            expect(Array.from(decodePage(encodePage(q, P), P))).toEqual(Array.from(q));
        }
        const flat = new Int32Array(P * P);
        expect(encodePage(flat, P).length).toBeLessThan(80);
    });
});
