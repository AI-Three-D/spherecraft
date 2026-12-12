// One feature placed on the patch: its hole, the smoothed ground it is
// measured from, its local frame, and the pieces built for it so far.

import { createHole } from './hole.js';
import { patchFrame } from './patchFrame.js';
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
     */
    constructor({ generator, params, centre, latticeMeters, tree, world }) {
        this.generator = generator;
        this.tree = tree;
        this.radius = world.radius;
        this.heightScale = world.heightScale;
        const { values, notes, disabled } = generator.resolve(params, { latticeMeters });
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
        this.extent = this.hasMesh ? generator.extent(values) : { below: 0, above: 0 };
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
     * @returns {boolean} false while tiles are missing
     */
    prepare(heightAt) {
        if (this.ground) return true;
        const b = this.hole.bounds, m = this.tree.fineMeters;
        const step = GROUND_STEP, pad = 2 * step;
        const sizeX = (b.x1 - b.x0) * m, sizeY = (b.y1 - b.y0) * m;
        const width = Math.ceil((sizeX + 2 * pad) / step) + 1, height = Math.ceil((sizeY + 2 * pad) / step) + 1;
        const x = -(width - 1) * step / 2, y = -(height - 1) * step / 2;
        const raw = new Float32Array(width * height);
        const p = this.tree.bounds;
        for (let j = 0; j < height; j++) {
            for (let i = 0; i < width; i++) {
                const fx = Math.min(Math.max(this.centre.x + (x + i * step) / m, p.x0), p.x1);
                const fy = Math.min(Math.max(this.centre.y + (y + j * step) / m, p.y0), p.y1);
                const h = heightAt(fx, fy);
                if (h == null) return false;
                raw[j * width + i] = h;
            }
        }
        const data = blur(blur(raw, width, height), width, height);
        let off = 0;
        for (let i = 0; i < raw.length; i++) off = Math.max(off, Math.abs(raw[i] - data[i]));
        const anchorM = data[(height >> 1) * width + (width >> 1)];
        for (let i = 0; i < data.length; i++) data[i] -= anchorM;
        this.ground = { step, width, height, x, y, data };
        // How far the drawn ground may stand off this one: what was smoothed away, plus finer detail.
        this.groundSlackM = Math.min(2 * off + 2, 24);
        this.frame = patchFrame({ face: this.tree.face, x: this.centre.x, y: this.centre.y, heightM: anchorM, fineGrid: this.tree.fineGrid, radius: this.radius });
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
        let lo = Infinity, hi = -Infinity;
        for (let j = clampTo(Math.floor((rect[1] - g.y) / g.step), g.height); j <= clampTo(Math.ceil((rect[3] - g.y) / g.step), g.height); j++) {
            for (let i = clampTo(Math.floor((rect[0] - g.x) / g.step), g.width); i <= clampTo(Math.ceil((rect[2] - g.x) / g.step), g.width); i++) {
                lo = Math.min(lo, g.data[j * g.width + i]);
                hi = Math.max(hi, g.data[j * g.width + i]);
            }
        }
        const { below, above } = withFeature && this.hasMesh ? this.generator.extent(this.values, rect) : { below: 0, above: 0 };
        return [this.frame.heightM + lo - below - this.groundSlackM, this.frame.heightM + hi + above + this.groundSlackM];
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
