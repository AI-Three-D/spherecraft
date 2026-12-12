// Free-standing rocks in the lab: which there are, where, and which are drawn
// at what detail.
//
// Rocks are placed in cells of rockPlacement.js around the camera, or all side
// by side in a gallery. Each is put on the ground from the finest heights read
// back so far, and again when finer ones arrive.

import { CELL, gallery, scatterCell, seatRock } from './rockPlacement.js';
import { RockLibrary } from './rockLibrary.js';
import { GROUND_FLOATS, INSTANCE_BYTES, RockRenderer } from './rockDraw.js';
import { LODS } from './rockMesher.js';

export const ROCK_MODES = Object.freeze([[0, 'none'], [1, 'gallery'], [2, 'scattered']]);
export const ROCK_PARAMS = Object.freeze([
    { key: 'rocks', label: 'Rocks', type: 'select', value: 0, options: ROCK_MODES },
    { key: 'rockTheme', label: 'Rock', type: 'select', value: 0, options: [[0, 'grey'], [1, 'brown']] },
    { key: 'rockOutcrops', label: 'Outcrops', value: 0.6, min: 0, max: 1 },
    { key: 'rockSlabs', label: 'Slabs', value: 0.5, min: 0, max: 1 },
    { key: 'rockRubble', label: 'Loose blocks', value: 0.6, min: 0, max: 1 },
    { key: 'rockSize', label: 'Size', value: 1, min: 0.5, max: 2.5 },
    { key: 'rockGrass', label: 'Grass on soil', type: 'toggle', value: true },
    { key: 'rockRange', label: 'Range (m)', value: 1400, min: 200, max: 3000, step: 50, digits: 0 },
    { key: 'rockPixels', label: 'Pixels per cell', value: 2.2, min: 0.5, max: 8 },
    { key: 'rockSeed', label: 'Seed', value: 1, min: 1, max: 99, step: 1, digits: 0 },
]);
/** Parameters that change where rocks are. */
const PLACING = ['rocks', 'rockOutcrops', 'rockSlabs', 'rockRubble', 'rockSize', 'rockSeed'];
/** Rocks smaller than this on screen are left out, pixels. */
const SMALLEST = 2.5;
const CELLS_PER_FRAME = 24;

export class Rocks {
    /**
     * @param {GPUDevice} device
     * @param {string} format
     * @param {{ module: GPUShaderModule, terrainLayout: GPUBindGroupLayout }} o
     */
    constructor(device, format, { module, terrainLayout }) {
        this.device = device;
        this.library = new RockLibrary(device);
        this.renderer = new RockRenderer(device, format, { module, terrainLayout, library: this.library });
        this.data = new ArrayBuffer(this.renderer.maxInstances * INSTANCE_BYTES);
        this.slots = Array.from({ length: this.renderer.maxInstances }, (_, i) => this.renderer.maxInstances - 1 - i);
        this.cells = new Map();         // key -> { rocks, depth, x, y }
        this.list = null;
        this.pending = 0;               // cells that still wait for heights or for their turn
    }

    /** Forget everything placed: the land or the patch changed. */
    clear() {
        for (const c of this.cells.values()) this._release(c);
        this.cells.clear();
        this.list = null;
        this.settings = null;
    }

    _release(cell) { for (const r of cell.rocks) this.slots.push(r.slot); cell.rocks = []; }

    /**
     * @param {object} o
     * @param {object} o.settings        values of ROCK_PARAMS
     * @param {object} o.site            where things are: { toPatch(position) -> {x, y}|null, land(x, y, depth?) -> height|null, depthAt(x, y) -> number, frameAt(x, y, h) -> { at, east, north, up }, centre: {x, y}, sizeM, coarsest }
     * @param {object} o.camera          flyCamera.js
     * @param {number} o.height          of the view, pixels
     */
    update({ settings, site, camera, height }) {
        const key = PLACING.map(k => settings[k]).join() + (settings.rocks === 1 ? `,${site.centre.x | 0},${site.centre.y | 0}` : '');
        if (this.settings !== key) { this.clear(); this.settings = key; }
        this.list = null;
        this.pending = 0;
        if (!settings.rocks) return;
        this.library.build().catch(() => {});
        const here = site.toPatch(camera.position);
        if (!here) return;
        this._place(settings, site, here);
        this.list = this._select(settings, camera, height);
    }

    _place(settings, site, here) {
        const { pieces } = this.library;
        if (settings.rocks === 1) {
            this._cell('gallery', site, site.centre.x, site.centre.y, () => gallery(pieces, site.centre.x, site.centre.y, { size: settings.rockSize }));
            return;
        }
        const o = { land: (x, y) => site.land(x, y, site.coarsest), seed: settings.rockSeed, outcrops: settings.rockOutcrops, slabs: settings.rockSlabs, rubble: settings.rockRubble, size: settings.rockSize, pieces };
        const range = settings.rockRange, reach = Math.ceil(range / CELL), cx = Math.floor(here.x / CELL), cy = Math.floor(here.y / CELL), last = Math.floor(site.sizeM / CELL) - 1;
        for (const [k, c] of this.cells) if (Math.hypot(c.x - here.x, c.y - here.y) > range * 1.15 + CELL) { this._release(c); this.cells.delete(k); }
        // Nearest first, a few per frame.
        let budget = CELLS_PER_FRAME;
        for (let ring = 0; ring <= reach; ring++) {
            for (let y = cy - ring; y <= cy + ring; y++) {
                for (let x = cx - ring; x <= cx + ring; x += Math.abs(y - cy) === ring ? 1 : 2 * ring || 1) {
                    const mx = (x + 0.5) * CELL, my = (y + 0.5) * CELL;
                    if (x < 1 || y < 1 || x >= last || y >= last || Math.hypot(mx - here.x, my - here.y) > range) continue;
                    if (budget <= 0) { if (!this.cells.has(`${x},${y}`)) this.pending++; continue; }
                    if (this._cell(`${x},${y}`, site, mx, my, () => scatterCell(x, y, o))) budget--;
                }
            }
        }
    }

    /** Make a cell, or seat its rocks again if finer heights have come. Returns whether there was work. */
    _cell(key, site, x, y, make) {
        let c = this.cells.get(key);
        const depth = site.depthAt(x, y);
        if (c && c.depth >= depth) return false;
        const items = c?.items ?? make();
        if (!items) { this.pending++; return true; }
        const { pieces } = this.library, seats = items.map(item => seatRock(item, pieces[item.piece], (a, b) => site.land(a, b)));
        if (seats.includes(null)) { this.pending++; return true; }
        if (c) this._release(c);
        c = { items, depth, x, y, rocks: [] };
        for (const seat of seats) {
            const slot = this.slots.pop();
            if (slot === undefined) break;
            const f = site.frameAt(seat.x, seat.y, seat.h), world = (v) => [0, 1, 2].map(i => f.east[i] * v[0] + f.north[i] * v[1] + f.up[i] * v[2]);
            this.device.queue.writeBuffer(this.renderer.ground, slot * GROUND_FLOATS * 4, seat.ground);
            c.rocks.push({ ...seat, slot, at: f.at, ax: world(seat.axes[0]), ay: world(seat.axes[1]), up: f.up, piece: pieces[seat.piece], radius: pieces[seat.piece].radius * seat.scale });
        }
        this.cells.set(key, c);
        return true;
    }

    /** Rocks in view with their level of detail, as instances sorted by what they draw. */
    _select(settings, camera, height) {
        const focal = height / (2 * Math.tan(camera.fovDeg * Math.PI / 360)), { position, forward, right, up, projection } = camera, fx = projection[0], fy = projection[5];
        const planes = [[right, fx], [right, -fx], [up, fy], [up, -fy]].map(([v, s]) => { const p = forward.map((f, i) => f + v[i] * s), l = Math.hypot(...p); return p.map(a => a / l); });
        const buckets = new Map();
        let rocks = 0;
        for (const c of this.cells.values()) for (const r of c.rocks) {
            rocks++;
            const at = r.at.map((a, i) => a - position[i]), d = Math.hypot(...at), near = Math.max(d - r.radius, 0.5);
            if (2 * r.radius * focal / Math.max(d, 1) < SMALLEST || planes.some(p => p[0] * at[0] + p[1] * at[1] + p[2] * at[2] < -r.radius)) continue;
            // The coarsest level whose cells are small enough, and of what is built the nearest to it.
            let lod = LODS.length - 1;
            while (lod > 0 && (r.piece.lods[lod]?.cell ?? r.piece.size / LODS[lod]) * r.scale * focal / near > settings.rockPixels) lod--;
            while (lod < LODS.length && !r.piece.lods[lod]) lod++;
            if (lod >= LODS.length) continue;
            const k = r.piece.index * LODS.length + lod, b = buckets.get(k);
            if (b) b.push([r, at]); else buckets.set(k, [[r, at]]);
        }
        const f = new Float32Array(this.data), u = new Uint32Array(this.data), draws = [];
        let count = 0, triangles = 0;
        for (const [k, list] of buckets) {
            const lod = k % LODS.length, piece = this.library.pieces[(k - lod) / LODS.length], mesh = piece.lods[lod];
            draws.push({ mesh, first: count, count: list.length, lod });
            triangles += mesh.indexCount / 3 * list.length;
            for (const [r, at] of list) {
                const o = count++ * 16;
                f.set([...at, r.scale, ...r.ax, (r.slot * 0.618) % 1, ...r.ay], o);
                u[o + 11] = r.slot * GROUND_FLOATS;
                f.set(r.reach, o + 12);
                u[o + 14] = k; u[o + 15] = lod;
            }
        }
        return { data: this.data, count, draws, triangles, rocks };
    }

    draw(pass, terrainGroup, settings) { this.renderer.draw(pass, terrainGroup, this.list, { theme: settings.rockTheme, grass: settings.rockGrass }); }

    get settled() { return !this.settings || this.settings.startsWith('0') || (this.library.ready && !this.pending); }

    /**
     * A rock worth looking at, nearest to a point.
     * @param {string[]} kinds
     * @param {{x: number, y: number}} from
     */
    find(kinds, from) {
        let best = null;
        for (const c of this.cells.values()) for (const r of c.rocks) {
            if (!kinds.includes(r.piece.kind)) continue;
            const score = r.scale * r.piece.size / (60 + Math.hypot(r.x - from.x, r.y - from.y));
            if (!best || score > best.score) best = { ...r, score };
        }
        return best;
    }
}
