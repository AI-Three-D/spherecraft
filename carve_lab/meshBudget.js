// How many pieces to mesh per frame so that it takes about a given GPU time.
//
// The cost of a piece is measured, not guessed: GPU time of the meshing
// passes over the pieces they held. It starts pessimistic, and is corrected
// as timings arrive a few frames late.

export class MeshBudget {
    constructor({ msPerPiece = 1.5 } = {}) { this.msPerPiece = msPerPiece; this.passes = []; }

    /** Pieces to record this frame. At least one: something has to happen. */
    pieces(budgetMs, most) { return Math.max(1, Math.min(most, Math.floor(budgetMs / this.msPerPiece))); }

    /** A pass with this many pieces was recorded. Passes are timed in the same order. */
    recorded(pieces) { this.passes.push(pieces); if (this.passes.length > 240) this.passes.shift(); }

    /** GPU time of the oldest pass not timed yet; NaN if it could not be timed. */
    timed(ms) {
        const pieces = this.passes.shift();
        if (!pieces || !(ms > 0)) return;
        const each = ms / pieces;
        // Up quickly, down slowly: an overrun is a dropped frame, caution only costs time.
        this.msPerPiece += (each - this.msPerPiece) * (each > this.msPerPiece ? 0.5 : 0.08);
    }
}
