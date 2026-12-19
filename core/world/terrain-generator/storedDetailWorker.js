// core/world/terrain-generator/storedDetailWorker.js: decodes the stored level's pages off the main thread
// (storedDetailCache.js). Message in { id, bytes, S }, out { id, q } (Int32Array S x S, transferred).
import { decodePage } from './storedDetailCodec.js';

self.onmessage = e => {
    const { id, bytes, S } = e.data;
    const q = decodePage(bytes, S);
    self.postMessage({ id, q }, [q.buffer]);
};
