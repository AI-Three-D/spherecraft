// core/renderer/atmosphere/index.js
//
// Entry point for the atmosphere LUTs. The factory lives here rather than on
// the AtmosphericScatteringLUT base class, so the base class does not import
// its own subclass.

import { WebGPUAtmosphericScatteringLUT } from './webGPUAtmosphericScatteringLUT.js';

export { AtmosphericScatteringLUT } from './atmosphericScatteringLUT.js';
export { WebGPUAtmosphericScatteringLUT };

/**
 * Create and initialize the atmosphere LUT for the active backend.
 * @param {object} backend
 * @param {object} uniformManager
 */
export async function createAtmosphericScatteringLUT(backend, uniformManager) {
    const instance = new WebGPUAtmosphericScatteringLUT(backend, uniformManager);
    await instance.initialize();
    return instance;
}
