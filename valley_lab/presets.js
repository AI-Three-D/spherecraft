export const KNOBS = [
    { key: 'incision', label: 'Incision', min: 0, max: 2, description: 'Deepens valleys where runoff concentrates.' },
    { key: 'creep', label: 'Hillslope softness', min: 0, max: 2, description: 'Rounds banks and removes small, sharp breaks in slope.' },
    { key: 'walls', label: 'Wall steepness', min: 0.3, max: 2, description: 'Keeps steep walls closer to channels in competent rock.' },
    { key: 'sediment', label: 'Sediment supply', min: 0, max: 2, description: 'Builds floors and fans where incoming flow loses grade.' },
    { key: 'floor', label: 'Floodplain width', min: 0.25, max: 2, description: 'Widens the low-gradient valley floor beside a channel.' },
    { key: 'terraces', label: 'Terrace pulses', min: 0, max: 2, description: 'Leaves benches above an incising channel where the ground can support them.' },
    { key: 'uplift', label: 'Uplift', min: 0, max: 2, description: 'Lifts high-relief terrain in the game’s convergent belts.' },
];

export const PRESETS = {
    mapped: { name: 'Regional mix', incision: 1.05, creep: 0.68, walls: 1, sediment: 0.72, floor: 0.75, terraces: 0.35, uplift: 0.65 },
    ravines: { name: 'Rounded ravines', incision: 0.93, creep: 1.15, walls: 0.55, sediment: 0.45, floor: 0.37, terraces: 0, uplift: 0.85 },
    gorges: { name: 'Rock gorges', incision: 1.6, creep: 0.30, walls: 1.8, sediment: 0.20, floor: 0.25, terraces: 0.4, uplift: 0.90 },
    alluvial: { name: 'Alluvial valleys', incision: 0.85, creep: 0.65, walls: 0.45, sediment: 1.55, floor: 1.65, terraces: 0.15, uplift: 0.4 },
    terraces: { name: 'Terraces and fans', incision: 1.25, creep: 0.48, walls: 0.95, sediment: 1.25, floor: 0.8, terraces: 1.8, uplift: 0.75 },
};

export const METHODS = {
    raw: 'Unfiltered land',
    runev: 'RuneVision',
    single: 'Single-flow grid',
    split: 'Multiple-flow grid',
    droplets: 'Hydraulic droplets',
    profile: 'Reach-guided profiles',
    hybrid: 'Profiles + local transport',
    screened: 'Soft valley profiles',
};
