// Build both explicit receiver stages for an offline candidate field bake.
// A zero-metre sea stage is a valid destination, just like a lake stage.
export function candidateMouths({sourceArcM,destinationArcM,sourceLevelM,destinationLevelM,halfWidthM,landM}) {
    if(![sourceArcM,destinationArcM,sourceLevelM,destinationLevelM,halfWidthM,landM].every(Number.isFinite)||
       sourceArcM<0||destinationArcM<=sourceArcM||destinationLevelM>sourceLevelM||halfWidthM<=0||landM<0)
        throw new Error('Invalid candidate river mouth or stage');
    return {srcLevel:sourceLevelM,destLevel:destinationLevelM,mouths:[
        {s:sourceArcM,level:sourceLevelM,hw:halfWidthM,sign:-1,landM},
        {s:destinationArcM,level:destinationLevelM,hw:halfWidthM,sign:1,landM},
    ]};
}
