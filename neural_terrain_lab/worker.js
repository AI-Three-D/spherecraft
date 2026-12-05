import { createGrid, drainage, evolve, waterFeatures } from './landscape.js';
import { setAge, terrainFeatures } from './model.js';
import { compareTerrain, riverCandidates } from './metrics.js';

function solved(grid, height, flow = drainage(grid, height)) {
    return { height, receiver: flow.receiver, discharge: flow.discharge, ...waterFeatures(grid, height, flow) };
}

let state;
self.onmessage = ({ data }) => {
    const { id, type } = data;
    try {
        const start = performance.now();
        if (type === 'simulate') {
            const { size, spacing, seaLevel, proto, baseline, age, steps, halo } = data;
            const grid = createGrid(size, spacing, seaLevel);
            const gridMs = performance.now() - start;
            const initialFlow = drainage(grid, proto, undefined, true);
            const prepStart = performance.now();
            const drainageMs = prepStart - start - gridMs;
            const features = terrainFeatures(grid, proto, initialFlow);
            setAge(features, age);
            const prepMs = performance.now() - start;
            const teacherStart = performance.now();
            const teacher = evolve(grid, proto, { age, steps, initialFlow, onStep: (step, total) => {
                if (step % 8 === 0 || step === total) self.postMessage({ id, progress: step / total });
            } });
            const teacherMs = performance.now() - teacherStart + prepStart - start;
            const result = {
                proto: solved(grid, proto, initialFlow),
                baseline: solved(grid, baseline),
                teacher: solved(grid, teacher.height, teacher.flow),
            };
            state = { grid, halo, result };
            self.postMessage({
                id, features, result, prepMs, gridMs, drainageMs, descriptorMs: prepMs - gridMs - drainageMs,
                teacherMs, sediment: teacher.sediment,
            }, [features.buffer]);
        } else if (type === 'evaluate') {
            const { grid, halo, result } = state;
            const student = solved(grid, data.height);
            const routingMs = performance.now() - start;
            const score = (reference, layer) => compareTerrain(grid, halo, reference.height, layer.height, reference, layer);
            const guide = riverCandidates(grid, halo, result.proto.discharge, data.riverScore, result.teacher.river);
            self.postMessage({ id, student, guide, routingMs, scores: {
                proto: score(result.teacher, result.proto), baseline: score(result.teacher, result.baseline),
                student: score(result.teacher, student), towardsRuneVision: score(result.baseline, student),
            } });
        } else if (type === 'compareAtlas') {
            const { size, spacing, seaLevel, age, halo, source, sourceIsProto, predictions } = data;
            const grid = createGrid(size, spacing, seaLevel);
            const teacher = sourceIsProto ? evolve(grid, source, { age }) : null;
            const reference = teacher ? solved(grid, teacher.height, teacher.flow) : solved(grid, source);
            const results = {};
            for (const [name, values] of Object.entries(predictions)) {
                const layer = solved(grid, values);
                const scores = compareTerrain(grid, halo, reference.height, layer.height, reference, layer);
                results[name] = { layer, scores };
            }
            self.postMessage({ id, reference, results });
        }
    } catch (error) {
        self.postMessage({ id, error: error.message });
    }
};
