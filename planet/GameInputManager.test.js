import { describe, expect, it, vi } from 'vitest';
import { GameInputManager } from './GameInputManager.js';

describe('GameInputManager key listeners', () => {
    it('passes every keydown to its listeners after recording the key, and stops after removal', () => {
        const input = new GameInputManager({});
        const seen = [];
        const remove = input.addKeyListener(e => seen.push([e.code, input.keys.has(e.code)]));
        input._onKeyDown({ code: 'KeyG', key: 'g' });
        remove();
        input._onKeyDown({ code: 'KeyB', key: 'b' });
        expect(seen).toEqual([['KeyG', true]]);
        expect(input.keys.has('KeyB')).toBe(true);
    });
    it('keeps going when a listener throws', () => {
        const input = new GameInputManager({});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const after = vi.fn();
        input.addKeyListener(() => { throw new Error('boom'); });
        input.addKeyListener(after);
        input._onKeyDown({ code: 'KeyH', key: 'h' });
        expect(after).toHaveBeenCalledTimes(1);
        expect(input.keys.has('KeyH')).toBe(true);
        expect(error).toHaveBeenCalledTimes(1);
        error.mockRestore();
    });
});
