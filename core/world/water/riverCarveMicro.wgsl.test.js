import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { createRiverCarveWgsl } from './riverCarve.wgsl.js';

// The micro hold beside the rivers (riverCarveMicroAt) compiled without a GPU (naga), with a stub field lookup:
// a WGSL error there hangs every terrain pipeline, which the CPU tests do not see.
describe('river carve micro hold WGSL', () => {
    it('validates', () => {
        const full = createRiverCarveWgsl({});
        const a = full.indexOf('fn riverMicroSmin'), b = full.indexOf('fn riverCarveMicroAt'), e = full.indexOf('\n}\n', b) + 3;
        expect(a).toBeGreaterThan(0);
        const src = `struct RF { found: bool, value: vec4<f32> }
fn riverFieldAt(d: vec3<f32>) -> RF { var r: RF; r.found = true; r.value = vec4<f32>(d, 0.0); return r; }
struct RiverCarveLake { level: f32, F: f32, depthM: f32, found: bool, }
fn riverCarveLakeAt(d: vec3<f32>) -> RiverCarveLake { return RiverCarveLake(0.0, 0.0, 0.0, false); }
${full.slice(a, full.indexOf('}', a) + 1)}
${full.slice(b, e)}
@compute @workgroup_size(1) fn main() { let x = riverCarveMicroAt(vec3<f32>(0.0), 1.0, 2.0); }`;
        expect(() => validate(parseWgsl(src))).not.toThrow();
    });
});
