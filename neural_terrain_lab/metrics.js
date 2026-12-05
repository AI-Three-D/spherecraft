export function compareTerrain(grid, halo, reference, height, teacherWater, water) {
    const { size, spacing } = grid;
    let abs = 0, squared = 0, slopeAbs = 0, n = 0, lakeUnion = 0, lakeIntersection = 0;
    let refRivers = 0, rivers = 0, recovered = 0, valid = 0;
    const nearby = (mask, x, y) => {
        for (let v = -2; v <= 2; v++) {
            for (let u = -2; u <= 2; u++) {
                if (u * u + v * v <= 4 && mask[(y + v) * size + x + u]) return true;
            }
        }
        return false;
    };
    for (let y = halo; y < size - halo; y++) {
        for (let x = halo; x < size - halo; x++) {
            const i = y * size + x;
            if (reference[i] <= grid.seaLevel && height[i] <= grid.seaLevel) continue;
            const err = height[i] - reference[i];
            const dx = (height[i + 1] - height[i - 1]) - (reference[i + 1] - reference[i - 1]);
            const dy = (height[i + size] - height[i - size]) - (reference[i + size] - reference[i - size]);
            abs += Math.abs(err);
            squared += err ** 2;
            slopeAbs += Math.hypot(dx, dy) / (2 * spacing);
            const targetLake = Number.isFinite(teacherWater.level[i]) && teacherWater.level[i] !== grid.seaLevel;
            const candidateLake = Number.isFinite(water.level[i]) && water.level[i] !== grid.seaLevel;
            if (targetLake || candidateLake) lakeUnion++;
            if (targetLake && candidateLake) lakeIntersection++;
            if (teacherWater.river[i]) {
                refRivers++;
                if (nearby(water.river, x, y)) recovered++;
            }
            if (water.river[i]) {
                rivers++;
                if (nearby(teacherWater.river, x, y)) valid++;
            }
            n++;
        }
    }
    const recall = refRivers ? recovered / refRivers : 0;
    const precision = rivers ? valid / rivers : 0;
    return {
        mae: n ? abs / n : null, rmse: n ? Math.sqrt(squared / n) : null, slopeError: n ? slopeAbs / n : null,
        riverF1: refRivers + rivers ? (precision + recall ? 2 * precision * recall / (precision + recall) : 0) : null,
        lakeIoU: lakeUnion ? lakeIntersection / lakeUnion : null,
    };
}

// Compare the same search budget for the learned guide and the proto
// discharge, with candidate coverage measured against evolved stream cells.
export function riverCandidates(grid, halo, discharge, score, teacherRiver) {
    const { size, count } = grid;
    const land = [];
    for (let y = halo; y < size - halo; y++) {
        for (let x = halo; x < size - halo; x++) {
            const i = y * size + x;
            if (score[i] > -100) land.push(i);
        }
    }
    const budget = Math.ceil(land.length * 0.10);
    const select = values => {
        const sorted = land.slice().sort((a, b) => values[b] - values[a] || a - b);
        const mask = new Uint8Array(count);
        for (let i = 0; i < budget; i++) mask[sorted[i]] = 1;
        return mask;
    };
    const learned = select(score), proto = select(discharge);
    let rivers = 0, learnedHits = 0, protoHits = 0;
    for (const i of land) {
        if (!teacherRiver[i]) continue;
        rivers++;
        learnedHits += learned[i];
        protoHits += proto[i];
    }
    return { learned, proto, scores: {
        learned: rivers ? learnedHits / rivers : null, proto: rivers ? protoHits / rivers : null,
    } };
}
