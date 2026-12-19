// Lines that cliffs stand on: contours of a smooth field over the patch.
//
// Going along a line the plateau is on its left. Around the lines a grid holds,
// per node, the distance to the nearest one (negative on the plateau's side)
// and how far along the line that is.

/** Distances are kept up to here, metres: as far as anything depends on a wall. */
export const LINE_REACH = 110;
const SPACING = 6;              // metres between points of a finished line

/** Contours of a grid as chains of [x, y] in nodes, higher values on the right. `closed` chains don't repeat their first point. */
export function traceContours(f, n, level) {
    const next = new Map(), points = new Map(), entered = new Set();
    const at = (i, j) => f[j * n + i] - level || 1e-6;
    for (let j = 0; j < n - 1; j++) {
        for (let i = 0; i < n - 1; i++) {
            const c = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]], v = c.map(p => at(...p));
            // Crossed edges, counter-clockwise; `up` where the value rises on the way round.
            const crossed = [];
            for (let e = 0; e < 4; e++) {
                const a = v[e], b = v[(e + 1) & 3];
                if (a < 0 === b < 0) continue;
                const key = e === 0 ? 2 * (j * n + i) : e === 1 ? 2 * (j * n + i + 1) + 1 : e === 2 ? 2 * ((j + 1) * n + i) : 2 * (j * n + i) + 1;
                if (!points.has(key)) { const t = a / (a - b), p = c[e], q = c[(e + 1) & 3]; points.set(key, [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); }
                crossed.push({ key, up: a < 0 });
            }
            crossed.forEach((e, k) => {
                if (!e.up) return;
                const down = crossed[(k + 1) % crossed.length];
                next.set(e.key, down.key);
                entered.add(down.key);
            });
        }
    }
    const chains = [], done = new Set();
    const follow = (start) => {
        const chain = [];
        let key = start;
        for (; key !== undefined && !done.has(key); key = next.get(key)) { done.add(key); chain.push(points.get(key)); }
        chains.push({ points: chain, closed: key === start });
    };
    for (const key of next.keys()) if (!entered.has(key)) follow(key);
    for (const key of next.keys()) if (!done.has(key)) follow(key);
    return chains;
}

/** Evenly spaced points along a chain, its corners rounded off. */
function smoothLine({ points, closed }, spacing, rounds = 5) {
    let p = points;
    for (let r = 0; r < rounds; r++) {
        p = p.map((q, i) => {
            if (!closed && (i === 0 || i === p.length - 1)) return q;
            const a = p[(i + p.length - 1) % p.length], b = p[(i + 1) % p.length];
            return [(a[0] + 2 * q[0] + b[0]) / 4, (a[1] + 2 * q[1] + b[1]) / 4];
        });
    }
    if (closed) p = [...p, p[0]];
    const arc = [0];
    for (let i = 1; i < p.length; i++) arc.push(arc[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
    const length = arc[arc.length - 1], count = Math.max(2, Math.round(length / spacing)), out = [];
    for (let k = 0, i = 0; k <= count; k++) {
        const s = length * k / count;
        while (i < p.length - 2 && arc[i + 1] < s) i++;
        const t = (s - arc[i]) / Math.max(arc[i + 1] - arc[i], 1e-9);
        out.push({ x: p[i][0] + (p[i + 1][0] - p[i][0]) * t, y: p[i][1] + (p[i + 1][1] - p[i][1]) * t, s });
    }
    return { points: out, closed, length };
}

/** One pass of a 5-point binomial blur over an n × n grid, clamped at its borders. */
export function blurred(f, n) {
    let from = f;
    for (const step of [1, n, 1, n]) {
        const to = new Float32Array(from.length);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const at = j * n + i, k = step === 1 ? i : j;
            to[at] = (from[k > 0 ? at - step : at] + 2 * from[at] + from[k < n - 1 ? at + step : at]) / 4;
        }
        from = to;
    }
    return from;
}

/**
 * @param {Float32Array} field   n × n, negative on the plateau; the lines are its zeros
 * @param {object} o
 * @param {number} o.n
 * @param {number} o.step        metres between nodes
 * @param {number} o.number      lines of different numbers get different starts along
 * @returns {{ lines: Array<{ points: Array<{x: number, y: number, s: number, nx: number, ny: number}>, closed: boolean, length: number }>, distance: Float32Array, along: Float32Array }}
 *   points in metres from the patch's corner; (nx, ny) points into the valley
 */
export function cliffLines(field, { n, step, number }) {
    const smooth = blurred(field, n);
    const lines = traceContours(smooth, n, 0).map(c => smoothLine({ ...c, points: c.points.map(p => [p[0] * step, p[1] * step]) }, SPACING));
    const distance = Float32Array.from(smooth, v => (v < 0 ? -LINE_REACH : LINE_REACH)), along = new Float32Array(n * n), nearest = new Float32Array(n * n).fill(LINE_REACH);
    lines.forEach((line, k) => {
        const p = line.points, last = p.length - 1, start = 1000 * (number + 1) + 3777 * k;
        p.forEach((q, i) => {
            const a = p[i > 0 ? i - 1 : line.closed ? last - 1 : 0], b = p[i < last ? i + 1 : line.closed ? 1 : last], l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
            q.nx = (b.y - a.y) / l; q.ny = -(b.x - a.x) / l;
        });
        for (let i = 0; i < last; i++) {
            const a = p[i], b = p[i + 1], dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy || 1;
            const range = (u, v) => [Math.max(0, Math.ceil((Math.min(u, v) - LINE_REACH) / step)), Math.min(n - 1, Math.floor((Math.max(u, v) + LINE_REACH) / step))];
            const [x0, x1] = range(a.x, b.x), [y0, y1] = range(a.y, b.y);
            for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
                const px = x * step - a.x, py = y * step - a.y, t = Math.min(Math.max((px * dx + py * dy) / l2, 0), 1), ex = px - t * dx, ey = py - t * dy, d = Math.hypot(ex, ey), at = y * n + x;
                if (d >= nearest[at]) continue;
                nearest[at] = d;
                // Close to the line its own side counts, further away the field's: that holds around tight corners too.
                const side = d < 2 * step ? ex * (a.nx + (b.nx - a.nx) * t) + ey * (a.ny + (b.ny - a.ny) * t) : smooth[at];
                distance[at] = side < 0 ? -d : d;
                along[at] = start + a.s + (b.s - a.s) * t;
            }
        }
    });
    return { lines, distance, along };
}
