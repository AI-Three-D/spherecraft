// Which segments are in view, nearest first.

import { framePosition } from './patchFrame.js';

/** The terrain's vertices on the rim can stand off the bounds a little: stitching moves them. */
const MARGIN = 2;       // cells

/** A segment's corners relative to its feature's anchor, metres, and their middle and radius. */
export function segmentCorners(segment, feature) {
    const { frame, hole } = feature, { bounds, cellFine, cell, originX, originY, level } = segment;
    const corners = [];
    for (let k = 0; k < 8; k++) {
        const c = bounds.map((b, a) => ((k >> a) & 1 ? b[1] + MARGIN : b[0] - MARGIN));
        corners.push(framePosition(frame, hole.originX + originX + c[0] * cellFine - frame.x, hole.originY + originY + c[1] * cellFine - frame.y, (level + c[2]) * cell - frame.heightM));
    }
    const centre = [0, 1, 2].map(a => corners.reduce((s, c) => s + c[a], 0) / 8);
    return { corners, centre, radius: Math.max(...corners.map(c => Math.hypot(c[0] - centre[0], c[1] - centre[1], c[2] - centre[2]))) };
}

/**
 * @param {object[]} segments      drawn segments of one feature (segmentPool.js)
 * @param {import('./carvedFeature.js').CarvedFeature} feature
 * @param {{ position: number[], forward: number[], right: number[], up: number[], projection: ArrayLike<number> }} camera
 * @returns {object[]} those that reach into the view, nearest first
 */
export function segmentsInView(segments, feature, camera) {
    const at = feature.frame.anchor.map((a, k) => a - camera.position[k]), dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const { forward, right, up } = camera, fx = camera.projection[0], fy = camera.projection[5];
    const add = (a, b, s) => a.map((v, i) => v + b[i] * s);
    // Inside is where all of these are positive. The near plane is the side planes' business: they meet at the camera.
    const planes = [add(forward, right, fx), add(forward, right, -fx), add(forward, up, fy), add(forward, up, -fy)];
    const seen = [];
    for (const s of segments) {
        const box = (s.box ??= segmentCorners(s, feature));
        const outside = planes.some((p) => { const o = dot(p, at); return box.corners.every(c => dot(p, c) + o < 0); });
        if (!outside) seen.push({ s, d: Math.hypot(...box.centre.map((c, k) => c + at[k])) - box.radius });
    }
    return seen.sort((a, b) => a.d - b.d).map(e => e.s);
}
