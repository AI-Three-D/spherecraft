import { expect, it } from 'vitest';
import { buildSegmentArray } from './lodSegments.js';

it('halves the segments per LOD down to the minimum', () => {
    expect(buildSegmentArray(128)).toEqual([128, 64, 32, 16, 8, 4, 4]);
    expect(buildSegmentArray(100, 3)).toEqual([100, 50, 25, 12]);
    expect(buildSegmentArray(2, 2, 4)).toEqual([4, 4, 4]);
    expect(buildSegmentArray(64.7, 1, 8)).toEqual([64, 32]);
});
