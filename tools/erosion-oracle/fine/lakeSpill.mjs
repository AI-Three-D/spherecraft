// A lake's level on the ground the game draws (refineLakes.mjs): the solve finds its lakes on a grid of 25 m (the
// lowest of 4 x 4 samples a cell), and the game's ground between those samples (the relief, the meso gullies) is
// finer: at 2 m a lake's water ran on past its sill, under its level, to the edge of its mask, and the game drew it
// there as a wall of water over lower ground (owner 2026-12-17: 43 of 62 lakes round o15, median 0.18 m). Here its
// level is what the game's ground holds inside its mask, and its body the water that ground connects to it.
//
// The grid: nx x ny fine cells; inside (Uint8Array) the cells of the lake's mask, nat (Float32Array) their ground.
// seeds (Uint8Array, optional): cells of the lake's body as the solve had it, where its water is; without, the
// lowest cell inside.

/**
 * Lowest pass (m) from each inside cell to the mask's edge: a priority flood (4 neighbours, as the river field's
 * water connects) from the inside cells next to the outside or the grid's edge. Each cell is reached once, its
 * value final then (the frontier leaves in rising order); cells lower than the frontier go by a plain queue.
 * Infinity outside.
 */
export function spillHeights({ nx, ny, inside, nat }) {
    const n = nx * ny, spill = new Float32Array(n).fill(Infinity), seen = new Uint8Array(n);
    const heap = new Int32Array(n), pit = new Int32Array(n);
    let size = 0, ph = 0, pt = 0;
    const push = (k) => {
        let c = size++;
        while (c > 0) {
            const p = (c - 1) >> 1;
            if (spill[heap[p]] <= spill[k]) break;
            heap[c] = heap[p]; c = p;
        }
        heap[c] = k;
    };
    const pop = () => {
        const top = heap[0], last = heap[--size];
        let c = 0;
        for (;;) {
            const l = 2 * c + 1;
            if (l >= size) break;
            const m = l + 1 < size && spill[heap[l + 1]] < spill[heap[l]] ? l + 1 : l;
            if (spill[heap[m]] >= spill[last]) break;
            heap[c] = heap[m]; c = m;
        }
        if (size) heap[c] = last;
        return top;
    };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const k = j * nx + i;
        if (!inside[k]) continue;
        const edge = i === 0 || j === 0 || i === nx - 1 || j === ny - 1 || !inside[k - 1] || !inside[k + 1] || !inside[k - nx] || !inside[k + nx];
        if (edge) { spill[k] = nat[k]; seen[k] = 1; push(k); }
    }
    while (size || ph < pt) {
        const k = ph < pt ? pit[ph++] : pop();
        const i = k % nx, j = (k - i) / nx, v = spill[k];
        for (let side = 0; side < 4; side++) {
            const a = i + (side === 0) - (side === 1), b = j + (side === 2) - (side === 3);
            if (a < 0 || b < 0 || a >= nx || b >= ny) continue;
            const q = b * nx + a;
            if (!inside[q] || seen[q]) continue;
            seen[q] = 1;
            if (nat[q] <= v) { spill[q] = v; pit[pt++] = q; } else { spill[q] = nat[q]; push(q); }
        }
    }
    return spill;
}

/**
 * The lake's level and its water on this ground: { level, main, deepest, drop, leaky, parts }.
 * Its body: the water under the solve's level (cells connected under it) holding the most seeds (or the most cells,
 * with none); level: the solve's, or under the lowest way out from its deepest seed by eps (cells down its outflow let
 * out lower; any cell of its bulk, held together under that way out, has the same); with fill (a lake with an outlet)
 * that way out's less eps, over the solve's too: the drawn ground's relief can raise a sill as well as lower it, and a
 * lake under its sill drained by a river cut a trench through it (owner o10, 2026-12-18).
 * main (Uint8Array): all the water under that level the ground holds (none of it reaching the extent's edge) that
 * holds seeds, each basin at least minCells (the body always): at 2 m one lake of the solve's 25 m nodes is often
 * several basins at its level, parted by ridges a node never saw, and keeping the largest alone dropped the rest
 * (18 of 27 km2 of one lake) and led a river 23 km to it.
 * deepest: main's lowest cell; leaky: cells under the level whose water the ground lets out of the extent.
 * The body by count, not by the deepest cell: a pit in its rings or its margin, deeper than the lake, stood for the
 * lake and took its level (a valley below it: 96 m).
 */
export function refineLakeLevel({ nx, ny, inside, nat, level, seeds = null, eps = 0.05, minCells = 1, fill = false }) {
    const n = nx * ny, spill = spillHeights({ nx, ny, inside, nat });
    const queue = new Int32Array(n), label = new Int32Array(n).fill(-1);
    const edge = (k) => {
        const i = k % nx, j = (k - i) / nx;
        return i === 0 || j === 0 || i === nx - 1 || j === ny - 1 || !inside[k - 1] || !inside[k + 1] || !inside[k - nx] || !inside[k + nx];
    };
    // the water under a level in components: label (from base), per component its cells, seeds, and whether it
    // reaches the extent's edge
    const components = (under, base) => {
        const out = [];
        for (let k0 = 0; k0 < n; k0++) {
            if (!inside[k0] || label[k0] >= base || !(nat[k0] < under)) continue;
            const id = base + out.length;
            let t = 0, cnt = 0, sd = 0, open = false;
            label[k0] = id; queue[t++] = k0;
            for (let h = 0; h < t; h++) {
                const k = queue[h], i = k % nx, j = (k - i) / nx;
                cnt++; if (seeds?.[k]) sd++; if (!open && edge(k)) open = true;
                for (let side = 0; side < 4; side++) {
                    const a = i + (side === 0) - (side === 1), b = j + (side === 2) - (side === 3);
                    if (a < 0 || b < 0 || a >= nx || b >= ny) continue;
                    const q = b * nx + a;
                    if (label[q] >= base || !inside[q] || !(nat[q] < under)) continue;
                    label[q] = id; queue[t++] = q;
                }
            }
            out.push({ id, cnt, sd, open });
        }
        return out;
    };
    const main = new Uint8Array(n);
    const first = components(level, 0);
    if (!first.length) return { level, main, deepest: -1, drop: 0, leaky: 0, parts: 0 };
    const body = first.reduce((a, c) => (c.sd > a.sd || (c.sd === a.sd && c.cnt > a.cnt) ? c : a));
    let rep = -1;
    for (let k = 0; k < n; k++) if (label[k] === body.id && (!seeds || !body.sd || seeds[k]) && (rep < 0 || nat[k] < nat[rep])) rep = k;
    // fill (a lake with an outlet): at its sill, risen or fallen; else never over the solve's level.
    const out = fill ? spill[rep] - eps : Math.min(level, spill[rep] - eps);
    const repLabel = () => label[rep];
    const comps = components(out, first.length);
    const keep = new Set();
    for (const c of comps) {
        if (c.open) continue;
        if (c.id === repLabel() || (c.sd > 0 && (!seeds || c.cnt >= minCells))) keep.add(c.id);
    }
    // no seeds anywhere (none given): its body's water
    if (!keep.size && nat[rep] < out) keep.add(repLabel());
    let deepest = -1;
    for (let k = 0; k < n; k++) if (keep.has(label[k])) { main[k] = 1; if (deepest < 0 || nat[k] < nat[deepest]) deepest = k; }
    let leaky = 0;
    for (let k = 0; k < n; k++) if (inside[k] && !main[k] && nat[k] < out && spill[k] < out) leaky++;
    return { level: out, main, deepest, drop: level - out, leaky, parts: keep.size };
}

/**
 * The lowest way from each inside cell to the water (water: Uint8Array, cells of the lake's own water): a priority
 * flood from the water outward (4 neighbours), each cell's height the highest ground on the lowest route (minimax),
 * its parent the side the route goes on toward the water. Where a river's end and the lake's water came apart (its
 * level lowered on the drawn ground, refineLakes.mjs), this is the way the water takes between them: down the ground
 * to the lake, over the lowest sill where it must cross one. { height: Float32Array (Infinity unreached),
 * parent: Int8Array (side 0..3: +x, -x, +y, -y toward the water; -1 at the water and unreached) }.
 */
export function waterPaths({ nx, ny, inside, nat, water }) {
    const n = nx * ny, height = new Float32Array(n).fill(Infinity), parent = new Int8Array(n).fill(-1), seen = new Uint8Array(n);
    const heap = new Int32Array(n), pit = new Int32Array(n);
    let size = 0, ph = 0, pt = 0;
    const push = (k) => {
        let c = size++;
        while (c > 0) {
            const p = (c - 1) >> 1;
            if (height[heap[p]] <= height[k]) break;
            heap[c] = heap[p]; c = p;
        }
        heap[c] = k;
    };
    const pop = () => {
        const top = heap[0], last = heap[--size];
        let c = 0;
        for (;;) {
            const l = 2 * c + 1;
            if (l >= size) break;
            const m = l + 1 < size && height[heap[l + 1]] < height[heap[l]] ? l + 1 : l;
            if (height[heap[m]] >= height[last]) break;
            heap[c] = heap[m]; c = m;
        }
        if (size) heap[c] = last;
        return top;
    };
    for (let k = 0; k < n; k++) if (water[k] && inside[k]) { height[k] = nat[k]; seen[k] = 1; pit[pt++] = k; }
    while (size || ph < pt) {
        const k = ph < pt ? pit[ph++] : pop();
        const i = k % nx, j = (k - i) / nx, v = height[k];
        for (let side = 0; side < 4; side++) {
            const a = i + (side === 0) - (side === 1), b = j + (side === 2) - (side === 3);
            if (a < 0 || b < 0 || a >= nx || b >= ny) continue;
            const q = b * nx + a;
            if (!inside[q] || seen[q]) continue;
            seen[q] = 1; parent[q] = side ^ 1;
            if (nat[q] <= v) { height[q] = v; pit[pt++] = q; } else { height[q] = nat[q]; push(q); }
        }
    }
    return { height, parent };
}

/** The cells from k to the water along waterPaths' parents (k first, a water cell last), or null if unreached. */
export function traceToWater(parent, nx, k, water) {
    const out = [k];
    for (let guard = 0; !water[k]; guard++) {
        const s = parent[k];
        if (s < 0 || guard > parent.length) return null;
        const i = k % nx, j = (k - i) / nx;
        k = (j + (s === 2) - (s === 3)) * nx + i + (s === 0) - (s === 1);
        out.push(k);
    }
    return out;
}
