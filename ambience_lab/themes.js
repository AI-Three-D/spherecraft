// Density is signed: negative densities use the synthetic forest footprint.
export const atmospheres = {
 none:{name:'None',color:[0,0,0],density:0},
 forest:{name:'Deep forest',color:[.27,.34,.28],density:-.002},
 cursed:{name:'Cursed woodland',color:[.31,.36,.39],density:-.0025},
 dreamy:{name:'Dreamlike meadow',color:[.52,.46,.48],density:.0012},
 surreal:{name:'Ancient landscape',color:[.36,.42,.42],density:.0012},
 coastal:{name:'Coastal morning',color:[.55,.60,.59],density:.0018},
 highlands:{name:'Cold highlands',color:[.45,.52,.57],density:.0012},
 drylands:{name:'Drylands',color:[.59,.48,.36],density:.0015},
 rain:{name:'After rain',color:[.42,.48,.47],density:.0015},
};
// Placeholder particles establish an independent budget and selection contract.
export const lifeThemes = {
 none:{name:'None',kind:0,count:0},
 leaves:{name:'Falling leaves',kind:1,count:28},
 birds:{name:'Bird flocks',kind:2,count:12},
 seabirds:{name:'Seabirds',kind:3,count:12},
 bees:{name:'Bees and butterflies',kind:4,count:18},
 insects:{name:'Sparse insects',kind:5,count:12},
 pollen:{name:'Pollen and spores',kind:6,count:20},
 rain:{name:'After-rain drifts',kind:7,count:14},
};
