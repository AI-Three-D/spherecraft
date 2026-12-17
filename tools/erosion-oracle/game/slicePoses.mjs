// Poses inside the windows of a spliced level (splice_windows.py), chosen by rule, for renderPoses.mjs (POSES=file):
//
//   node tools/erosion-oracle/game/slicePoses.mjs EXPORT_DIR SPLICED_LEVEL_DIR OUT_JSON
//
// Per window, inside its core (a quarter of the core's width from its edge): the two largest lakes, each from the
// shore at 40 m and from 600 m up, looking at the lake's centre; the river with the largest discharge, from 120 m
// over it looking down it; and the window from 2.5 km up, looking at its centre. Every pose stands over the export's
// drawn ground (aboveGroundM), so the same file serves any export of the same level.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { faceUVToDir, dirToFaceUV } from '../../../core/world/hydrology/waterGraph.js';
import { decodeRows } from './riverNetwork.mjs';

const [exportDir, levelDir, outJson] = process.argv.slice(2);
if (!outJson) { console.error('usage: slicePoses.mjs EXPORT_DIR SPLICED_LEVEL_DIR OUT_JSON'); process.exit(2); }
const meta = JSON.parse(await readFile(join(levelDir, 'meta.json'), 'utf8'));
const R = meta.radius, N = meta.N;
const { lakes } = JSON.parse(await readFile(join(exportDir, 'lakes.json'), 'utf8'));
const { rivers } = JSON.parse(await readFile(join(exportDir, 'rivers.json'), 'utf8'));
const unit = v => { const l = Math.hypot(...v); return v.map(x => x / l); };
const add = (a, b, s = 1) => a.map((x, i) => x + s * b[i]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const at = (d, h = 0) => unit(d).map(x => +(x * (R + h)).toFixed(1));
// a point dM metres from direction d along the tangent direction t
const step = (d, t, dM) => unit(add(unit(d), t, dM / R));
const poses = [];
for (const w of meta.spliced.windows) {
    const m = 0.25 * (w.nx - 2 * w.halo);
    const inside = d => {
        const f = dirToFaceUV(unit(d));
        if (f.face !== w.face) return false;
        const i = f.u * N - w.i0, j = f.v * N - w.j0;
        return i >= w.halo + m && j >= w.halo + m && i <= w.nx - w.halo - m && j <= w.ny - w.halo - m;
    };
    const centre = faceUVToDir(w.face, (w.i0 + w.nx / 2) / N, (w.j0 + w.ny / 2) / N);
    const north = unit(cross(cross(centre, [0, 1, 0]), centre).map(x => -x));
    const own = lakes.filter(l => inside(l.centre)).sort((a, b) => b.areaKm2 - a.areaKm2).slice(0, 2);
    own.forEach((l, k) => {
        const r = Math.sqrt(l.areaKm2 / Math.PI) * 1000;
        const e = l.frame.e1;
        const shore = step(l.centre, e, -(r + 300)), far = step(l.centre, e, -(r + 2500));
        const target = at(l.centre, l.levelM);
        const p1 = at(shore, 0), p2 = at(far, 0);
        poses.push({ name: `${w.site}-lake${k + 1}`, aboveGroundM: 40, pos: p1, look: add(p1, add(target, p1, -1), 0.01),
            checks: `lake ${l.label} (${l.areaKm2.toFixed(2)} km2): shoreline shape and detail, water level against the ground, outlet` });
        poses.push({ name: `${w.site}-lake${k + 1}-above`, aboveGroundM: 600, pos: p2, look: add(p2, add(target, p2, -1), 0.01),
            checks: `lake ${l.label} from above: outline, inflows and outlet river` });
    });
    const own_r = rivers.map(r => ({ r, rows: decodeRows(r) })).filter(({ rows }) => rows.length > 20 && inside(rows[Math.floor(rows.length / 2)]))
        .sort((a, b) => b.r.qMax - a.r.qMax)[0];
    if (own_r) {
        const rows = own_r.rows, a = rows[Math.floor(rows.length * 0.3)], b = rows[Math.floor(rows.length * 0.6)];
        const p = at(a.slice(0, 3), 0);
        poses.push({ name: `${w.site}-river`, aboveGroundM: 120, pos: p, look: add(p, add(at(b.slice(0, 3), b[3]), p, -1), 0.01),
            checks: `largest river (Q ${own_r.r.qMax.toFixed(1)} m3/s): channel in its valley, width and character along it, no trench` });
    }
    const pv = at(step(centre, north, -7000), 0);
    poses.push({ name: `${w.site}-overview`, aboveGroundM: 2500, pos: pv, look: add(pv, add(at(centre, 0), pv, -1), 0.01),
        checks: 'the window from above: lakes, rivers, valleys' });
}
await writeFile(outJson, JSON.stringify({ about: `poses in the windows of ${levelDir}`, radius: R, poses }, null, 1));
console.log(poses.map(p => p.name).join(' '));
