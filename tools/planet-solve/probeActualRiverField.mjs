// Bake a positive-budget, 2 m bank-audited candidate through the
// actual riverField implementation. Diagnostic only: lake budgets are partial,
// this uses one fixed width and the teacher terrain is not yet authoritative.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cellDir} from '../../core/world/hydrology/waterGraph.js';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';

const [input,candidatesDir,refineDir,auditDir,output,sourceArg,protectArg,detailArg]=process.argv.slice(2);
if(!input||!candidatesDir||!refineDir||!auditDir||!output||(sourceArg!==undefined&&!/^\d+$/.test(sourceArg))||(protectArg!==undefined&&!['--protect-wet','--protect-halo'].includes(protectArg))||
   (detailArg!==undefined&&detailArg!=='--subpixel'))
    throw new Error('Use INPUT CANDIDATES REFINEMENT FINE_AUDIT OUTPUT [SOURCE_ID] [--protect-wet|--protect-halo] [--subpixel]');
const sha=b=>createHash('sha256').update(b).digest('hex');
const sources=['tools/planet-solve/probeActualRiverField.mjs','core/world/water/riverField.js','valley_lab/sample.js',
    'core/world/hydrology/waterGraph.js','core/world/terrain-generator/lakeTable.js','core/world/water/riverShapeNoise.js',
    'core/world/water/riverSection.js','core/world/water/riverFlow.js','core/world/water/rockFlow.js',
    'tools/planet-solve/candidateMouths.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(sources.map(async p=>[p,sha(await readFile(p))])));
const mBytes=await readFile(join(input,'manifest.json')),m=JSON.parse(mBytes);
const cb=await readFile(join(candidatesDir,'connections.json')),cs=JSON.parse(await readFile(join(candidatesDir,'summary.json')));
const rb=await readFile(join(refineDir,'report.json')),refine=JSON.parse(rb),ab=await readFile(join(auditDir,'report.json')),audit=JSON.parse(ab);
if(cs.inputManifestSHA256!==sha(mBytes)||cs.filesSHA256['connections.json']!==sha(cb)||
   refine.inputManifestSHA256!==sha(mBytes)||refine.candidateSHA256!==sha(cb)||
   audit.inputManifestSHA256!==sha(mBytes)||audit.candidateSHA256!==sha(cb)||audit.refinementSHA256!==sha(rb)||audit.settings.stationSpacingM!==2)
    throw new Error('Candidate audit provenance mismatch');
const paths=new Map(JSON.parse(cb).connections.map(x=>[x.source,x]));
const checks=['stageMismatchSamples','unexpectedWaterSamples','cutOverLimitSamples','aboveGroundSamples','uphillSamples','overSlopeSamples','leftBankMissing','rightBankMissing'];
const valid=new Set(audit.results.filter(x=>checks.every(k=>x[k]===0)&&(x.partialBudgetM3PerYear??0)>0).map(x=>x.source));
const choices=refine.results.filter(x=>x.status==='centreline-feasible'&&valid.has(x.source)).sort((a,b)=>paths.get(a.source).lengthM-paths.get(b.source).lengthM||a.source-b.source);
if(!choices.length)throw new Error('No eligible diagnostic candidate');
const selected=sourceArg===undefined?choices[0]:choices.find(x=>x.source===Number(sourceArg));
if(!selected)throw new Error('Requested source is not an eligible diagnostic candidate');
const candidate=paths.get(selected.source),stageBytes=await readFile(join(refineDir,selected.stageFile));
if(sha(stageBytes)!==selected.stageSHA256)throw new Error('Corrupt fitted stage');
const stages=Array.from(new Float64Array(stageBytes.buffer.slice(stageBytes.byteOffset,stageBytes.byteOffset+stageBytes.byteLength)));
const nodes=candidate.path.map(id=>cellDir(id,m.faceSize)),dirs=[];
for(let i=0;i<nodes.length-1;i++){
    const a=nodes[i],b=nodes[i+1],len=m.radiusM*Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]),steps=Math.max(1,Math.ceil(len/2));
    for(let j=0;j<steps;j++){const t=j/steps,v=a.map((x,k)=>x*(1-t)+b[k]*t),l=Math.hypot(...v);dirs.push(v[0]/l,v[1]/l,v[2]/l,0);}
}
dirs.push(...nodes.at(-1),0);
if(dirs.length/4!==stages.length)throw new Error('Fitted stage count mismatch');
await mkdir(output,{recursive:false});
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(600000);
    page.on('console',x=>{if(['error','warn'].includes(x.type()))console.error('[page]',x.text());});
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js');
        const field=await import('/core/world/water/riverField.js');
        const {candidateMouths}=await import('/tools/planet-solve/candidateMouths.js');
        const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'}),device=await adapter.requestDevice();
        device.addEventListener('uncapturederror',e=>console.error(e.error.message));const sampler=await createValleySampler(device);
        window.bakeCandidateField=async({dirs,stages,sourceKey,targetKey,targetId,protectWet,protectHalo,subpixel})=>{
            const R=sampler.radius,settings=field.RIVER_FIELD;
            async function sample(directions){
                const count=directions.length/4,ground=new Float32Array(count),levels=new Float32Array(count).fill(NaN),
                    kind=new Uint8Array(count),owner=new Array(count);
                for(let start=0;start<count;start+=4096){
                    let end=Math.min(count,start+4096),mid=Math.floor((start+end-1)/2),centre=Array.from(directions.slice(mid*4,mid*4+3)),radius=0;
                    for(let i=start;i<end;i++){const k=i*4,dot=Math.min(1,Math.max(-1,directions[k]*centre[0]+directions[k+1]*centre[1]+directions[k+2]*centre[2]));radius=Math.max(radius,Math.acos(dot)*R);}
                    if(radius>16000)throw new Error('Field sampling request exceeds the local window cap');
                    const prior=sampler.lakeSurveyStats();sampler.prepareArea(centre,radius+256);
                    if((sampler.lakeSurveyStats().evictedRecent??0)!==(prior.evictedRecent??0))throw new Error('Lake table evicted recent records');
                    const data=await sampler.read(directions.slice(start*4,end*4)),keys=new Map(sampler.lakeRecordKeys());
                    for(let i=start;i<end;i++){
                        const k=(i-start)*13,raw=data[k],auth=data[k+1],level=data[k+2],rel=data[k+3],slot=data[k+4];
                        const sea=auth<=sampler.seaLevel,wet=!sea&&slot>=0&&rel<1&&auth<level;
                        if(sea||wet){kind[i]=sea?2:1;levels[i]=sea?sampler.seaLevel:level;ground[i]=auth;
                            if(wet){owner[i]=keys.get(slot);if(owner[i]===undefined)throw new Error('Unknown authored lake');}}
                        else {const t=Math.max(0,Math.min(1,(rel-1.02)/.22)),shore=slot>=0?1-t*t*(3-2*t):0;
                            ground[i]=raw*(1-shore)+auth*shore;
                            if(slot>=0&&rel<1&&ground[i]<level+4)levels[i]=level;}
                    }
                }
                return {ground,levels,kind,owner};
            }
            const centreDirs=new Float32Array(dirs),centre=await sample(centreDirs),n=stages.length;
            let sourceExit=-1,targetStart=-1;
            for(let i=0;i<n;i++){
                const source=centre.kind[i]===1&&centre.owner[i]===sourceKey;
                const target=centre.kind[i]===2?targetId===0:centre.kind[i]===1&&centre.owner[i]===targetKey;
                if(source&&targetStart<0)sourceExit=i;
                if(target&&targetStart<0)targetStart=i;
                if(centre.kind[i]&&!source&&!target)throw new Error('Candidate intersects unexpected existing water');
            }
            if(sourceExit<0||targetStart<0||sourceExit>=targetStart)throw new Error('Candidate lake endpoints are not ordered');
            const indices=new Set([0,n-1,sourceExit,targetStart]);for(let i=0;i<n;i+=8)indices.add(i);
            const selected=[...indices].sort((a,b)=>a-b),stride=20,points=new Float32Array(selected.length*stride),arc=new Float64Array(selected.length),levels=new Float64Array(selected.length);
            let total=0;const fullArc=new Float64Array(n);
            for(let i=1;i<n;i++){const a=(i-1)*4,b=i*4;total+=R*Math.hypot(dirs[a]-dirs[b],dirs[a+1]-dirs[b+1],dirs[a+2]-dirs[b+2]);fullArc[i]=total;}
            for(let j=0;j<selected.length;j++){
                const i=selected[j],d=dirs.slice(i*4,i*4+3),w=stages[i];arc[j]=fullArc[i];levels[j]=w;
                points.set([d[0],d[1],d[2],w,5,1,1,1,w,0,0,0,0,w,-1e4,-1e4,w,1,-1e20,0],j*stride);
            }
            const mouth=candidateMouths({sourceArcM:fullArc[sourceExit],destinationArcM:fullArc[targetStart],
                sourceLevelM:stages[0],destinationLevelM:stages.at(-1),halfWidthM:5,landM:64});
            const river=field.extendRiverEnds({rec:{points,stride,mouths:mouth.mouths},arc,levels,rid:71,srcLevel:mouth.srcLevel,destLevel:mouth.destLevel},R,settings);
            const L=field.riverFieldLayout(R,settings),start=performance.now(),prep=field.prepareRiverFieldBake({rivers:[river],L,o:settings});
            console.log(`Candidate field: ${prep.keys.length} pages, ${prep.dirs4.length/4} natural samples`);
            const sampled=await sample(prep.dirs4),lakeCand=new Float32Array(sampled.levels);
            const protectedWet=protectWet?Uint8Array.from(sampled.kind,x=>x?1:0):null;
            let protectedGround=null;
            if(protectHalo){
                const pp=L.P*L.P,slots=new Map(prep.keys.map((k,i)=>[k,i]));protectedGround=new Uint8Array(protectedWet.length);
                for(let g=0;g<protectedWet.length;g++)if(protectedWet[g]){
                    const p=Math.floor(g/pp),t=g-p*pp,i=t%L.P,j=Math.floor(t/L.P),q=field.pageOf(prep.keys[p],L);
                    for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++){
                        const x=q.pi*L.P+i+dx,y=q.pj*L.P+j+dy;if(x<0||y<0||x>=L.T||y>=L.T)continue;
                        const pi=Math.floor(x/L.P),pj=Math.floor(y/L.P),s=slots.get(field.pageKey(q.face,pi,pj,L));
                        if(s!==undefined)protectedGround[s*pp+(y-pj*L.P)*L.P+x-pi*L.P]=1;
                    }
                }
            }
            const baked=field.finishRiverFieldBake({rivers:[river],L,...prep,nat:sampled.ground,lakeCand,protectedWet,protectedGround,o:settings,debug:true});
            // Independently traverse the bake's wet raster. Connectivity across
            // cube faces is intentionally not inferred from its planar pages.
            const PP=L.P*L.P, slots=new Map(baked.keys.map((k,i)=>[k,i])),seen=new Uint8Array(baked.wet.length),queue=new Int32Array(baked.wet.length);
            let components=0,connected=false,sourceWet=0,targetWet=0,dryWet=0,overCutWet=0,raisedWet=0,maxWetCut=0,maxWetRaise=0;
            const surface={drySamples:0,dryOverCut:0,dryRaised:0,maxDryCutM:0,maxDryRaiseM:0,
                existingWaterSamples:0,existingBedChanged:0,maxExistingBedChangeM:0,existingStageChanged:0,maxExistingStageChangeM:0,
                interpolatedExistingSamples:0,interpolatedBedChanged:0,maxInterpolatedBedChangeM:0,interpolatedStageChanged:0,maxInterpolatedStageChangeM:0};
            for(let g=0;g<baked.wet.length;g++){
                const d=baked.delta[g];
                if(!sampled.kind[g]){surface.drySamples++;surface.maxDryCutM=Math.max(surface.maxDryCutM,-d);surface.maxDryRaiseM=Math.max(surface.maxDryRaiseM,d);
                    if(d < -24.01)surface.dryOverCut++;if(d>.05)surface.dryRaised++;}
                else {surface.existingWaterSamples++;const bed=Math.abs(d),stage=Math.abs(baked.level[g]-sampled.levels[g]);
                    surface.maxExistingBedChangeM=Math.max(surface.maxExistingBedChangeM,bed);surface.maxExistingStageChangeM=Math.max(surface.maxExistingStageChangeM,stage);
                    if(bed>.05)surface.existingBedChanged++;if(stage>.04)surface.existingStageChanged++;
                    const direction=prep.dirs4.subarray(g*4,g*4+3),v=field.sampleRiverField(baked.pages,L,direction);
                    if(v.found){surface.interpolatedExistingSamples++;surface.maxInterpolatedBedChangeM=Math.max(surface.maxInterpolatedBedChangeM,Math.abs(v.delta));
                        surface.maxInterpolatedStageChangeM=Math.max(surface.maxInterpolatedStageChangeM,Math.abs(v.W-sampled.levels[g]));
                        if(Math.abs(v.delta)>.05)surface.interpolatedBedChanged++;if(Math.abs(v.W-sampled.levels[g])>.04)surface.interpolatedStageChanged++;}}
            }
            for(let g=0;g<baked.wet.length;g++)if(baked.wet[g]){
                if(sampled.kind[g]===1&&sampled.owner[g]===sourceKey)sourceWet++;
                else if((targetId===0&&sampled.kind[g]===2)||(sampled.kind[g]===1&&sampled.owner[g]===targetKey))targetWet++;
                else if(!sampled.kind[g]){dryWet++;const d=baked.delta[g];maxWetCut=Math.max(maxWetCut,-d);maxWetRaise=Math.max(maxWetRaise,d);
                    if(d < -24.01)overCutWet++;if(d>.05)raisedWet++;}
                if(seen[g])continue;
                components++;let head=0,tail=0,source=false,target=false;queue[tail++]=g;seen[g]=1;
                while(head<tail){const at=queue[head++],p=Math.floor(at/PP),t=at-p*PP,i=t%L.P,j=Math.floor(t/L.P),q=baked.pageInfo[p];
                    source ||= sampled.kind[at]===1&&sampled.owner[at]===sourceKey;
                    target ||= (targetId===0&&sampled.kind[at]===2)||(sampled.kind[at]===1&&sampled.owner[at]===targetKey);
                    for(const [di,dj] of [[1,0],[-1,0],[0,1],[0,-1]]){
                        const x=q.pi*L.P+i+di,y=q.pj*L.P+j+dj;if(x<0||y<0||x>=L.T||y>=L.T)continue;
                        const pi=Math.floor(x/L.P),pj=Math.floor(y/L.P),s=slots.get(field.pageKey(q.face,pi,pj,L));if(s===undefined)continue;
                        const next=s*PP+(y-pj*L.P)*L.P+x-pi*L.P;if(baked.wet[next]&&!seen[next]){seen[next]=1;queue[tail++]=next;}
                    }
                }
                if(source&&target)connected=true;
            }
            // Hypothetical continuous mask: retain the natural bed wherever
            // the sampled input owns water, while using the interpolated
            // field on adjacent land. This measures the transition; it does
            // not install or prove such a mask in the runtime shader.
            const shore={pairs:0,newSteepPairs:0,maxSlope:0,maxSlopeIncrease:0,maxLandCutM:0,
                note:'sampled same-face wet/dry neighbours; hypothetical water mask, not shader execution'};
            const wetEdges=[],dryEdges=[],boundarySeeds=new Set();
            for(let g=0;g<sampled.kind.length;g++){
                const p=Math.floor(g/PP),t=g-p*PP,i=t%L.P,j=Math.floor(t/L.P),q=baked.pageInfo[p];
                for(const [di,dj] of [[1,0],[0,1]]){
                    const x=q.pi*L.P+i+di,y=q.pj*L.P+j+dj;if(x>=L.T||y>=L.T)continue;
                    const pi=Math.floor(x/L.P),pj=Math.floor(y/L.P),s=slots.get(field.pageKey(q.face,pi,pj,L));if(s===undefined)continue;
                    const next=s*PP+(y-pj*L.P)*L.P+x-pi*L.P;
                    if(Boolean(sampled.kind[g])===Boolean(sampled.kind[next]))continue;
                    const wet=sampled.kind[g]?g:next,dry=wet===g?next:g;
                    const a=prep.dirs4.subarray(wet*4,wet*4+3),b=prep.dirs4.subarray(dry*4,dry*4+3);
                    if(subpixel){wetEdges.push(...a,0);dryEdges.push(...b,0);boundarySeeds.add(wet);}
                    const distance=R*Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);if(!(distance>0))throw new Error('Degenerate shore sampling');
                    const v=field.sampleRiverField(baked.pages,L,b),delta=v.found?v.delta:0;
                    const before=Math.abs(sampled.ground[dry]-sampled.ground[wet])/distance;
                    const after=Math.abs(sampled.ground[dry]+delta-sampled.ground[wet])/distance;
                    shore.pairs++;shore.maxSlope=Math.max(shore.maxSlope,after);shore.maxSlopeIncrease=Math.max(shore.maxSlopeIncrease,after-before);
                    shore.maxLandCutM=Math.max(shore.maxLandCutM,-delta);
                    if(after>Math.tan(35*Math.PI/180)&&before<=Math.tan(35*Math.PI/180))shore.newSteepPairs++;
                }
            }
            let boundary=null;
            let taperedRaster=null;
            if(subpixel){
                const wet=Float64Array.from(wetEdges),dry=Float64Array.from(dryEdges),count=wet.length/4;
                for(let step=0;step<8;step++){
                    const middle=new Float32Array(wet.length);
                    for(let i=0;i<count;i++){const k=i*4,x=wet[k]+dry[k],y=wet[k+1]+dry[k+1],z=wet[k+2]+dry[k+2],d=Math.hypot(x,y,z);
                        middle[k]=x/d;middle[k+1]=y/d;middle[k+2]=z/d;}
                    const sampledMiddle=await sample(middle);
                    for(let i=0;i<count;i++){const k=i*4,target=sampledMiddle.kind[i]?wet:dry;
                        target[k]=middle[k];target[k+1]=middle[k+1];target[k+2]=middle[k+2];}
                }
                const wetValue=await sample(new Float32Array(wet)),dryValue=await sample(new Float32Array(dry));
                boundary={pairs:count,wrongSide:0,addedJumpOver5cm:0,maxAddedJumpM:0,maxNaturalJumpM:0,maxFinalJumpM:0,maxGapM:0,
                    note:'eight midpoint classifications from GPU terrain; hypothetical exact wet mask, no shader execution'};
                for(let i=0;i<count;i++){
                    if(!wetValue.kind[i]||dryValue.kind[i]){boundary.wrongSide++;continue;}
                    const k=i*4,water=wet.subarray(k,k+3),land=dry.subarray(k,k+3),v=field.sampleRiverField(baked.pages,L,land),delta=v.found?v.delta:0;
                    const natural=Math.abs(dryValue.ground[i]-wetValue.ground[i]),final=Math.abs(dryValue.ground[i]+delta-wetValue.ground[i]);
                    boundary.maxNaturalJumpM=Math.max(boundary.maxNaturalJumpM,natural);boundary.maxFinalJumpM=Math.max(boundary.maxFinalJumpM,final);
                    boundary.maxAddedJumpM=Math.max(boundary.maxAddedJumpM,final-natural);
                    if(final-natural>.05)boundary.addedJumpOver5cm++;
                    boundary.maxGapM=Math.max(boundary.maxGapM,R*Math.hypot(water[0]-land[0],water[1]-land[1],water[2]-land[2]));
                }
                // Exploratory land-side tapers on the existing raster. The
                // distance estimate is from wet pixel centres, not a
                // continuous shoreline or another field bake.
                const distance=new Float32Array(baked.wet.length).fill(Infinity);
                for(const seed of boundarySeeds){const p=Math.floor(seed/PP),t=seed-p*PP,i=t%L.P,j=Math.floor(t/L.P),q=baked.pageInfo[p];
                    for(let dy=-3;dy<=3;dy++)for(let dx=-3;dx<=3;dx++){
                        const x=q.pi*L.P+i+dx,y=q.pj*L.P+j+dy;if(x<0||y<0||x>=L.T||y>=L.T)continue;
                        const pi=Math.floor(x/L.P),pj=Math.floor(y/L.P),s=slots.get(field.pageKey(q.face,pi,pj,L));if(s===undefined)continue;
                        const g=s*PP+(y-pj*L.P)*L.P+x-pi*L.P;if(sampled.kind[g])continue;
                        distance[g]=Math.min(distance[g],Math.max(0,(Math.hypot(dx,dy)-.5)*settings.texelM));
                    }
                }
                taperedRaster=[];
                for(const reach of [1,2,4])for(const shape of ['linear','smooth']){
                    const wetTrial=baked.wet.slice();let newlyDry=0;
                    for(let g=0;g<wetTrial.length;g++)if(wetTrial[g]&&!sampled.kind[g]&&distance[g]<reach){
                        const t=Math.max(0,Math.min(1,distance[g]/reach)),weight=shape==='linear'?t:t*t*(3-2*t);
                        if(sampled.ground[g]+baked.delta[g]*weight>=baked.level[g]-.02){wetTrial[g]=0;newlyDry++;}
                    }
                    const seenTrial=new Uint8Array(wetTrial.length),qTrial=new Int32Array(wetTrial.length);let head=0,tail=0,hitTarget=false;
                    for(let g=0;g<wetTrial.length;g++)if(wetTrial[g]&&sampled.kind[g]===1&&sampled.owner[g]===sourceKey){seenTrial[g]=1;qTrial[tail++]=g;}
                    while(head<tail){const g=qTrial[head++],p=Math.floor(g/PP),t=g-p*PP,i=t%L.P,j=Math.floor(t/L.P),q=baked.pageInfo[p];
                        if((targetId===0&&sampled.kind[g]===2)||(sampled.kind[g]===1&&sampled.owner[g]===targetKey))hitTarget=true;
                        for(const [di,dj] of [[1,0],[-1,0],[0,1],[0,-1]]){
                            const x=q.pi*L.P+i+di,y=q.pj*L.P+j+dj;if(x<0||y<0||x>=L.T||y>=L.T)continue;
                            const pi=Math.floor(x/L.P),pj=Math.floor(y/L.P),s=slots.get(field.pageKey(q.face,pi,pj,L));if(s===undefined)continue;
                            const next=s*PP+(y-pj*L.P)*L.P+x-pi*L.P;if(wetTrial[next]&&!seenTrial[next]){seenTrial[next]=1;qTrial[tail++]=next;}
                        }
                    }
                    taperedRaster.push({reachM:reach,shape,newlyDry,sourceToTargetConnected:hitTarget});
                }
                taperedRaster={trials:taperedRaster,note:'hypothetical tapers with approximate wet-centre distances on an existing same-face raster; require rebake and continuous-mask validation'};
            }
            let checked=0,missing=0,dry=0,underBed=0,overCut=0,uphill=0,maxStageDifference=0,lastW=null;
            for(let i=0;i<n;i++){
                if(centre.kind[i])continue;
                checked++;
                const d=dirs.slice(i*4,i*4+3),v=field.sampleRiverField(baked.pages,L,d);
                if(!v.found){missing++;continue;}
                if(v.sdf<=0)dry++;
                if(centre.ground[i]+v.delta>v.W-.05)underBed++;
                if(-v.delta>24+.01)overCut++;
                maxStageDifference=Math.max(maxStageDifference,Math.abs(v.W-stages[i]));
                if(lastW!==null&&v.W>lastW+.04)uphill++;
                lastW=v.W;
            }
            const bytes=new Uint8Array(baked.pages.packed.buffer,baked.pages.packed.byteOffset,baked.pages.packed.byteLength);
            let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
            return {checked,missing,dry,underBed,overCut,uphill,maxStageDifferenceM:maxStageDifference,
                sourceExitM:fullArc[sourceExit],targetStartM:fullArc[targetStart],pages:baked.pages.size,
                rasterConnectivity:{components,sourceWet,targetWet,dryWet,sourceToTargetConnected:connected,overCutWet,raisedWet,maxWetCutM:maxWetCut,maxWetRaiseM:maxWetRaise,
                    note:'4-neighbour bake raster; no cross-face adjacency; not an independent shader or final terrain audit'},
                surface,
                hypotheticalContinuousMaskShore:shore,
                hypotheticalSubpixelBoundary:boundary,
                hypotheticalTaperedRaster:taperedRaster,
                fieldStats:baked.stats,keys:[...baked.pages.keys()],packed:btoa(binary),seconds:(performance.now()-start)/1000};
        };
        return {radius:sampler.radius,seaLevel:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radius!==m.radiusM||info.seaLevel!==m.seaLevelM||info.worldFingerprint!==m.worldFingerprint)throw new Error('Field sampler world mismatch');
    const result=await page.evaluate(x=>window.bakeCandidateField(x),{dirs,stages,sourceKey:candidate.sourceKey,targetKey:candidate.targetKey,targetId:candidate.target,
        protectWet:!!protectArg,protectHalo:protectArg==='--protect-halo',subpixel:detailArg==='--subpixel'});
    const packed=Buffer.from(result.packed,'base64');delete result.packed;
    await writeFile(join(output,'pages.u32'),packed);await writeFile(join(output,'page-keys.json'),JSON.stringify(result.keys));delete result.keys;
    const sourceAtEnd=Object.fromEntries(await Promise.all(sources.map(async p=>[p,sha(await readFile(p))])));
    if(JSON.stringify(sourceAtEnd)!==JSON.stringify(sourceSHA256))throw new Error('Source changed during field bake');
    const report={scope:'actual riverField diagnostic on one partial-budget candidate; not production or final terrain',
        candidateSource:selected.source,candidateKey:selected.sourceKey,partialBudgetM3PerYear:selected.partialBudgetM3PerYear,
        protectedWet:!!protectArg,protectedGroundHaloPixels:protectArg==='--protect-halo'?2:0,
        inputManifestSHA256:sha(mBytes),candidateSHA256:sha(cb),refinementSHA256:sha(rb),fineAuditSHA256:sha(ab),sourceSHA256,
        filesSHA256:{'pages.u32':sha(packed),'page-keys.json':sha(await readFile(join(output,'page-keys.json')))},...result};
    await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
}finally{await browser.close();}
