// Render the fixed validation poses (poses.json) for one oracle export, and a labelled contact sheet:
// node tools/erosion-oracle/game/renderPoses.mjs OUT_DIR [query] [name ...]
//   query: game URL parameters, e.g. "planetCut=4&labNoClouds=1&oracle=t18w" (the default renders the default export)
//   names: only these poses (default all)
// Writes OUT_DIR/<pose>.jpg and .json (pose.mjs), OUT_DIR/summary.json (per pose: seconds, carved, errors) and
// OUT_DIR/sheet.jpg. A pose with aboveGroundM stands that high over the export's drawn ground (levelGrid.mjs drawn), looking
// the same way, so it holds on any export and radius; others stand where they say (RADIUS=metres: at the same height
// above the datum on a planet of that radius). Poses run one at a time (each in its own browser, as pose.mjs); do not
// run it beside a heavy GPU or node job.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { launchTerrainLab } from '../../neural-terrain/browser.mjs';
import { openAtlas } from './levelGrid.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const [outDir, query = 'planetCut=4&labNoClouds=1', ...names] = process.argv.slice(2);
if (!outDir) { console.error('usage: renderPoses.mjs OUT_DIR [query] [name ...]'); process.exit(2); }
// POSES=file: another pose set (game/slicePoses.mjs), default poses.json
const set = JSON.parse(await readFile(process.env.POSES ?? path.join(here, 'poses.json'), 'utf8'));
const R = Number(process.env.RADIUS ?? set.radius);
const at = p => { const l = Math.hypot(...p), k = (l - set.radius + R) / l; return p.map(x => (x * k).toFixed(1)).join(','); };
const poses = set.poses.filter(p => !names.length || names.includes(p.name));
// the export the query opens (planetCutPreview.js oracleExportName), for the poses over its ground
let atlas = null;
if (poses.some(p => p.aboveGroundM != null))
    atlas = await openAtlas(path.join(here, '../game-data', new URLSearchParams(query).get('oracle') || 'current'));
const placed = p => {
    if (p.aboveGroundM == null) return [at(p.pos), at(p.look)];
    const l = Math.hypot(...p.pos), d = p.pos.map(x => x / l), r = atlas.meta.radius + atlas.drawn(d) + p.aboveGroundM;
    const pos = d.map(x => x * r), look = pos.map((x, i) => x + p.look[i] - p.pos[i]);
    return [pos, look].map(v => v.map(x => x.toFixed(1)).join(','));
};
await mkdir(outDir, { recursive: true });

const run = promisify(execFile), summary = [];
for (const p of poses) {
    const out = path.join(outDir, p.name + '.jpg');
    const t0 = Date.now();
    let res = null, failed = null;
    try {
        await run(process.execPath, [path.join(here, 'pose.mjs'), out, ...placed(p), query], { maxBuffer: 1 << 26, timeout: 900000 });
        res = JSON.parse(await readFile(out.replace(/\.jpg$/, '.json'), 'utf8'));
    } catch (e) { failed = String(e.message ?? e).slice(0, 400); }
    const row = { name: p.name, checks: p.checks, seconds: (Date.now() - t0) / 1000, carved: res?.carved ?? null, fieldIdle: res?.fieldIdle ?? null, errors: res?.errors ?? null, failed };
    summary.push(row);
    console.log(p.name, failed ? 'FAILED ' + failed : `${row.seconds}s carved=${row.carved} errors=${row.errors?.length ?? 0}`);
}
await writeFile(path.join(outDir, 'summary.json'), JSON.stringify({ query, radius: R, poses: summary }, null, 1));

// contact sheet: drawn in a page (no image tooling needed), 3 across, each shot labelled with its name
const shots = [];
for (const s of summary) if (!s.failed) shots.push({ name: s.name, data: (await readFile(path.join(outDir, s.name + '.jpg'))).toString('base64') });
if (shots.length) {
    const browser = await launchTerrainLab();
    try {
        const page = await browser.newPage();
        const jpg = await page.evaluate(async (shots, title) => {
            const imgs = await Promise.all(shots.map(s => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = 'data:image/jpeg;base64,' + s.data; })));
            const cols = Math.min(3, imgs.length), w = 660, h = Math.round(w * imgs[0].height / imgs[0].width), head = 34;
            const c = document.createElement('canvas');
            c.width = cols * w; c.height = head + Math.ceil(imgs.length / cols) * h;
            const g = c.getContext('2d');
            g.fillStyle = '#111'; g.fillRect(0, 0, c.width, c.height);
            g.font = '20px sans-serif'; g.fillStyle = '#fff'; g.fillText(title, 10, 24);
            imgs.forEach((im, k) => {
                const x = (k % cols) * w, y = head + Math.floor(k / cols) * h;
                g.drawImage(im, x, y, w, h);
                g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(x, y, g.measureText(shots[k].name).width + 16, 30);
                g.fillStyle = '#fff'; g.fillText(shots[k].name, x + 8, y + 22);
            });
            return c.toDataURL('image/jpeg', 0.88).split(',')[1];
        }, shots, query);
        await writeFile(path.join(outDir, 'sheet.jpg'), Buffer.from(jpg, 'base64'));
        console.log('sheet', path.join(outDir, 'sheet.jpg'));
    } finally { await browser.close(); }
}
