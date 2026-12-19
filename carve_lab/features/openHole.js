// An empty hole, for studying the cut itself.

import { HOLE_SHAPES, rasterizeShape } from '../hole.js';

export const openHole = {
    id: 'open',
    label: 'Empty hole',
    sections: [{
        title: 'Hole', open: true, params: [
            { key: 'shape', label: 'Shape', type: 'select', value: 2, options: HOLE_SHAPES.map((s, i) => [i, s]) },
            { key: 'holeX', label: 'Width (m)', value: 96, min: 2, max: 512, step: 1, digits: 0 },
            { key: 'holeY', label: 'Depth (m)', value: 64, min: 2, max: 512, step: 1, digits: 0 },
            { key: 'seed', label: 'Blob seed', value: 3, min: 1, max: 50, step: 1, digits: 0 },
        ],
    }],
    resolve: (raw) => ({ values: { ...raw }, notes: [], disabled: new Set(raw.shape === 2 ? [] : ['seed']) }),
    footprint: (v, { latticeMeters }) => rasterizeShape(HOLE_SHAPES[v.shape], v.holeX / latticeMeters, v.holeY / latticeMeters, v.seed),
};
