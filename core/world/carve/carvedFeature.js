// One feature placed on the patch: its hole, the smoothed ground it is
// measured from, its local frame, and the pieces built for it so far.

import { createHole } from './hole.js';
import { patchFrame } from './patchFrame.js';
import { NODE, NODE_FLOATS } from './landform.js';
import { SegmentCut } from './insert/segmentCut.js';

/** Spacing of the smoothed ground's grid, metres. */
const GROUND_STEP = 8;
/** How far beyond the hole that grid reaches, at most, metres. */
export const GROUND_PAD = 3 * GROUND_STEP;

export class CarvedFeature {
    /**
     * @param {object} o
     * @param {object} o.generator      features/index.js
     * @param {object} o.params         control values, all of them
     * @param {{x: number, y: number}} o.centre   fine units on the face
     * @param {number} o.latticeMeters
     * @param {import('./patchTree.js').PatchTree} o.tree
     * @param {{radius: number, heightScale: number}} o.world
     * @param {object|null} [o.landform]     landform.js createLandform
     */
    constructor({ generator, params, centre, latticeMeters, tree, world, landform = null }) {
        this.generator = generator;
        this.tree = tree;
        this.radius = world.radius;
        this.heightScale = world.heightScale;
        this.landform = landform;
        const site = { landform, sizeM: (tree.bounds.x1 - tree.bounds.x0) * tree.fineMeters };
        const { values, notes, disabled } = generator.resolve(params, { latticeMeters, site });
        if (generator.wholePatch) centre = { x: (tree.bounds.x0 + tree.bounds.x1) / 2, y: (tree.bounds.y0 + tree.bounds.y1) / 2 };
        Object.assign(this, { values, notes, disabled });
        const { width, height, mask } = generator.footprint(values, { latticeMeters });
        const latticeFine = Math.round(latticeMeters / tree.fineMeters);
        this.hole = createHole({
            latticeFine, width, height, mask,
            originX: Math.round(centre.x / latticeFine - width / 2) * latticeFine,
            originY: Math.round(centre.y / latticeFine - height / 2) * latticeFine,
        });
        const b = this.hole.bounds;
        this.centre = { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
        this.hasMesh = !!generator.wgsl;
        this.extent = this.hasMesh && generator.extent ? generator.extent(values) : { below: 0, above: 0 };
        this.packed = this.hasMesh ? { table: new Float32Array(1), ...generator.pack(values) } : null;
        this.ground = null;
        this.cut = null;                // segmentCut.js, once the ground is known
        this.pieces = new Map();        // key -> { segment or null when empty, used }
        this.drawnSegments = null;
        this.gpu = null;                // buffers every build of this feature uses (insertMesher.js)
        this.error = null;
        this.createdAt = performance.now();
    }

    /**
     * Measure the ground under the feature. The feature is defined against
     * one smoothed ground, read from tiles of a fixed depth, so every mesh
     * depth builds the same shape.
     * @param {(x: number, y: number) => number|null} heightAt   metres at a fine-unit point, from that depth's tiles
     * @param {(x: number, y: number) => number|null} [oldAt]   the same without the landform
     * @returns {boolean} false while tiles are missing
     */
    prepare(heightAt, oldAt = heightAt) {
        if (this.ground) return true;
        const b = this.hole.bounds, m = this.tree.fineMeters;
        const step = GROUND_STEP, pad = 2 * step;
        const sizeX = (b.x1 - b.x0) * m, sizeY = (b.y1 - b.y0) * m;
        const width = Math.ceil((sizeX + 2 * pad) / step) + 1, height = Math.ceil((sizeY + 2 * pad) / step) + 1;
        const x = -(width - 1) * step / 2, y = -(height - 1) * step / 2;
        const raw = new Float32Array(width * height), old = new Float32Array(width * height);
        const p = this.tree.bounds;
        for (let j = 0; j < height; j++) {
            for (let i = 0; i < width; i++) {
                const fx = Math.min(Math.max(this.centre.x + (x + i * step) / m, p.x0), p.x1);
                const fy = Math.min(Math.max(this.centre.y + (y + j * step) / m, p.y0), p.y1);
                const h = heightAt(fx, fy), o = oldAt(fx, fy);
                if (h == null || o == null) return false;
                raw[j * width + i] = h;
                old[j * width + i] = o;
            }
        }
        const data = blur(blur(raw, width, height), width, height);
        // Where the rock's layers have their zero: the old surface, which the landform shifts. Smoothed, so that beds run level.
        let zero = old;
        if (this.landform) {
            const cornerX = (this.centre.x - p.x0) * m, cornerY = (this.centre.y - p.y0) * m, { nodes, n, step: s } = this.landform.survey;
            const shift = (i, j) => nodes[(Math.min(Math.max(j, 0), n - 1) * n + Math.min(Math.max(i, 0), n - 1)) * NODE_FLOATS + NODE.shift];
            for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) zero[j * width + i] += shift(Math.round((cornerX + x + i * step) / s), Math.round((cornerY + y + j * step) / s));
        }
        for (let i = 0; i < 5; i++) zero = blur(zero, width, height);
        const off = raw.map((h, i) => Math.abs(h - data[i]));
        const anchorM = data[(height >> 1) * width + (width >> 1)];
        for (let i = 0; i < data.length; i++) { data[i] -= anchorM; zero[i] -= anchorM; }
        this.ground = { step, width, height, x, y, data, zero, off };
        // How far the drawn ground may stand off this one: what was smoothed away, plus finer detail.
        this.groundSlackM = slack(off.reduce((a, b) => Math.max(a, b), 0));
        this.frame = patchFrame({ face: this.tree.face, x: this.centre.x, y: this.centre.y, heightM: anchorM, fineGrid: this.tree.fineGrid, radius: this.radius });
        // A generator that reads the ground (gorge.js measure: a valley's floor): its values, extent and data again.
        const measured = this.hasMesh && this.generator.measure?.(this.values, (x, y) => this.groundAt(x, y) - anchorM,
            { anchorM, latticeMeters: this.hole.latticeFine * this.tree.fineMeters });
        if (measured) {
            this.values = measured;
            this.extent = this.generator.extent(measured);
            this.packed = { table: new Float32Array(1), ...this.generator.pack(measured) };
            // The cells it needs now that it knows where it stands: the same box, fewer of them perhaps.
            const h = this.hole, { width, height, mask } = this.generator.footprint(measured, { latticeMeters: h.latticeFine * this.tree.fineMeters });
            if (width === h.width && height === h.height) this.hole = createHole({ latticeFine: h.latticeFine, originX: h.originX, originY: h.originY, width, height, mask });
        }
        if (this.tree.holeInside(this.hole)) this.cut = new SegmentCut(this, this.tree);
        return true;
    }

    /** Height (m) of the smoothed ground at metres from the patch centre. */
    groundAt(x, y) {
        const g = this.ground;
        const u = Math.min(Math.max((x - g.x) / g.step, 0), g.width - 1.001), v = Math.min(Math.max((y - g.y) / g.step, 0), g.height - 1.001);
        const i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, d = g.data, w = g.width;
        return this.frame.heightM + (d[j * w + i] * (1 - a) + d[j * w + i + 1] * a) * (1 - b) + (d[(j + 1) * w + i] * (1 - a) + d[(j + 1) * w + i + 1] * a) * b;
    }

    /** Lowest and highest the surface can be over a rectangle (fine units), metres above the planet's radius. */
    heightRange(x0, y0, x1, y1, withFeature = true) {
        const g = this.ground, m = this.tree.fineMeters;
        const rect = [(x0 - this.centre.x) * m, (y0 - this.centre.y) * m, (x1 - this.centre.x) * m, (y1 - this.centre.y) * m];
        const clampTo = (v, n) => Math.min(Math.max(v, 0), n - 1);
        let lo = Infinity, hi = -Infinity, off = 0, zeroLo = Infinity, zeroHi = -Infinity;
        for (let j = clampTo(Math.floor((rect[1] - g.y) / g.step), g.height); j <= clampTo(Math.ceil((rect[3] - g.y) / g.step), g.height); j++) {
            for (let i = clampTo(Math.floor((rect[0] - g.x) / g.step), g.width); i <= clampTo(Math.ceil((rect[2] - g.x) / g.step), g.width); i++) {
                lo = Math.min(lo, g.data[j * g.width + i]);
                hi = Math.max(hi, g.data[j * g.width + i]);
                off = Math.max(off, g.off[j * g.width + i]);
                zeroLo = Math.min(zeroLo, g.zero[j * g.width + i]);
                zeroHi = Math.max(zeroHi, g.zero[j * g.width + i]);
            }
        }
        if (withFeature && this.hasMesh && this.generator.layers) {
            const [high, low] = this.generator.layers(this.values, rect);
            return [this.frame.heightM + zeroLo - low, this.frame.heightM + zeroHi - high];
        }
        const { below, above } = withFeature && this.hasMesh ? this.generator.extent(this.values, rect) : { below: 0, above: 0 };
        return [this.frame.heightM + lo - below - slack(off), this.frame.heightM + hi + above + slack(off)];
    }

    /** Lowest and highest the ground can be over a rectangle (fine units), metres above the planet's radius. */
    groundRange(x0, y0, x1, y1) { return this.heightRange(x0, y0, x1, y1, false); }

    /** Segments being drawn. */
    get segments() { return this.drawnSegments ?? []; }

    clear(segmentPool) {
        for (const p of this.pieces.values()) if (p.segment) segmentPool.remove(p.segment);
        this.pieces.clear();
        this.drawnSegments = null;
        for (const b of Object.values(this.gpu ?? {})) b.destroy();
        this.gpu = null;
    }
}

/** How far drawn ground may stand off the smoothed one where smoothing moved it by `off`. */
const slack = (off) => Math.min(2 * off + 2, 24);

/** 5-point binomial blur, clamped at the borders. */
function blur(src, w, h) {
    const k = [1, 4, 6, 4, 1];
    const pass = (from, dx, dy) => {
        const out = new Float32Array(from.length);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                let s = 0;
                for (let i = -2; i <= 2; i++) {
                    const px = Math.min(Math.max(x + i * dx, 0), w - 1), py = Math.min(Math.max(y + i * dy, 0), h - 1);
                    s += k[i + 2] * from[py * w + px];
                }
                out[y * w + x] = s / 16;
            }
        }
        return out;
    };
    return pass(pass(src, 1, 0), 0, 1);
}
