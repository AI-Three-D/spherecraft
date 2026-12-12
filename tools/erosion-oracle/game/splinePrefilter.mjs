// tools/erosion-oracle/game/splinePrefilter.mjs
//
// The game draws the oracle's terrain as a cubic B-spline over its nodes (planetCutPreview.wgsl.js), which smooths:
// at a node the surface is (c[i-1] + 4 c[i] + c[i+1]) / 6 of the node values c, so a narrow valley's floor comes out
// above its nodes. The interpolating prefilter (Unser, Aldroubi & Eden 1991) writes coefficients c instead of the
// target heights t, solving (c[i-1] + 4 c[i] + c[i+1]) / 6 = t[i] along every row and then every column (the 2D
// spline is a tensor product): the drawn surface then passes through every target at its node.

/**
 * One line of n targets t (stride apart from start) to coefficients, in place. edge 'fixed': the end nodes keep their
 * targets (a face's edge, where the game draws bilinear between nodes); 'clamp': the taps past an end repeat the end
 * node (a window's edge: oracleWindowTap clamps). sub, diag: scratch of length n (Thomas algorithm).
 */
export function prefilterLine(v, start, stride, n, edge, sub, diag) {
    if (n < 3) return;
    const at = i => start + i * stride, fixed = edge === 'fixed';
    // rows: a = 1/6 under the diagonal, b on it, c = 1/6 over it (ends: fixed c = t; clamp 5/6 and 1/6)
    const b0 = fixed ? 1 : 5 / 6, c0 = fixed ? 0 : 1 / 6, an = fixed ? 0 : 1 / 6, bn = fixed ? 1 : 5 / 6;
    // forward sweep: diag[i] the reduced diagonal, sub[i] the reduced right-hand side
    diag[0] = b0; sub[0] = v[at(0)];
    for (let i = 1; i < n; i++) {
        const a = i === n - 1 ? an : 1 / 6, b = i === n - 1 ? bn : 4 / 6, cPrev = i === 1 ? c0 : 1 / 6;
        const m = a / diag[i - 1];
        diag[i] = b - m * cPrev;
        sub[i] = v[at(i)] - m * sub[i - 1];
    }
    // back substitution
    v[at(n - 1)] = sub[n - 1] / diag[n - 1];
    for (let i = n - 2; i >= 0; i--) {
        const c = i === 0 ? c0 : 1 / 6;
        v[at(i)] = (sub[i] - c * v[at(i + 1)]) / diag[i];
    }
}

/**
 * A grid of nx x ny node targets (row-major from offset) to B-spline coefficients, in place. 'fixed' keeps the whole
 * border at its targets (rows and columns on the border are left alone); 'clamp' filters every row and column.
 */
export function prefilterGrid(v, offset, nx, ny, edge) {
    const sub = new Float64Array(Math.max(nx, ny)), diag = new Float64Array(Math.max(nx, ny)), fixed = edge === 'fixed';
    for (let y = fixed ? 1 : 0; y < (fixed ? ny - 1 : ny); y++) prefilterLine(v, offset + y * nx, 1, nx, edge, sub, diag);
    for (let x = fixed ? 1 : 0; x < (fixed ? nx - 1 : nx); x++) prefilterLine(v, offset + x, nx, ny, edge, sub, diag);
}

/**
 * The planet's faces (6 of span^2 nodes, a face's edge nodes shared with its neighbours): coefficients inside, the
 * targets on and next to a face's edge, where the game draws bilinear and blends into the spline over the next two
 * nodes; the coefficients come in over that blend (a node's weight: smoothstep of (its distance to the edge - 1) / 2),
 * so the surface is continuous and passes through its targets wherever the spline is drawn alone.
 */
export function prefilterPlanet(nodes, span) {
    const targets = Float32Array.from(nodes), N = span - 1;
    for (let f = 0; f < 6; f++) prefilterGrid(nodes, f * span * span, span, span, 'fixed');
    const smooth = t => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };
    let moved = 0, maxM = 0;
    for (let f = 0; f < 6; f++) for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
        const k = f * span * span + y * span + x, e = Math.min(x, y, N - x, N - y), w = smooth((e - 1) * 0.5);
        nodes[k] = targets[k] + (nodes[k] - targets[k]) * w;
        const dm = Math.abs(nodes[k] - targets[k]);
        if (dm > 0.01) moved++;
        maxM = Math.max(maxM, dm);
    }
    return { moved, maxCoefficientShiftM: +maxM.toFixed(1) };
}
