// Independent sub-metre diagnostic of a previously baked candidate's mouths.
// This models a hypothetical continuous shoreline taper; it does not rebake
// the field, install a shader, or establish a complete lake water budget.
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cellDir} from '../../core/world/hydrology/waterGraph.js';
import {riverFieldLayout,sampleRiverField} from '../../core/world/water/riverField.js';
import {launchTerrainLab,labUrl} from '../neural-terrain/browser.mjs';
import {distanceToMask} from './distanceTransform.js';

const [input,candidatesDir,fieldDir,output,spacingArg='0.5']=process.argv.slice(2);
const spacing=Number(spacingArg);
if(!input||!candidatesDir||!fieldDir||!output||![.03125,.0625,.125,.25,.5].includes(spacing))
    throw new Error('Use INPUT CANDIDATES FIELD OUTPUT.json [0.03125|0.0625|0.125|0.25|0.5]');
const sha=b=>createHash('sha256').update(b).digest('hex');
const sourcePaths=['tools/planet-solve/probeFineMouth.mjs','tools/planet-solve/distanceTransform.js','core/world/water/riverField.js',
    'core/world/water/riverShapeNoise.js','core/world/water/riverSection.js','core/world/water/riverFlow.js','core/world/water/rockFlow.js',
    'valley_lab/sample.js','core/world/hydrology/waterGraph.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
const manifestBytes=await readFile(join(input,'manifest.json')),manifest=JSON.parse(manifestBytes);
const candidateBytes=await readFile(join(candidatesDir,'connections.json'));
const report=JSON.parse(await readFile(join(fieldDir,'report.json')));
const keysBytes=await readFile(join(fieldDir,'page-keys.json')),packedBytes=await readFile(join(fieldDir,'pages.u32'));
if(report.inputManifestSHA256!==sha(manifestBytes)||report.candidateSHA256!==sha(candidateBytes)||
   report.filesSHA256['page-keys.json']!==sha(keysBytes)||report.filesSHA256['pages.u32']!==sha(packedBytes)||
   report.sourceSHA256['core/world/water/riverField.js']!==sha(await readFile('core/world/water/riverField.js'))||!report.protectedWet)
    throw new Error('Baked field provenance mismatch');
const candidate=JSON.parse(candidateBytes).connections.find(c=>c.source===report.candidateSource);
if(!candidate)throw new Error('Missing candidate');
const layout=riverFieldLayout(manifest.radiusM),keys=JSON.parse(keysBytes),words=layout.TEX*2;
if(packedBytes.byteLength!==keys.length*words*4)throw new Error('Wrong packed field length');
const data=new Uint32Array(packedBytes.buffer.slice(packedBytes.byteOffset,packedBytes.byteOffset+packedBytes.byteLength));
const pages=new Map(keys.map((k,i)=>[k,data.subarray(i*words,(i+1)*words)]));
const nodes=candidate.path.map(id=>cellDir(id,manifest.faceSize)),dirs=[];
for(let i=0;i<nodes.length-1;i++){
    const a=nodes[i],b=nodes[i+1],distance=manifest.radiusM*Math.hypot(...a.map((v,k)=>v-b[k])),steps=Math.max(1,Math.ceil(distance/2));
    for(let j=0;j<steps;j++){const t=j/steps,v=a.map((x,k)=>x*(1-t)+b[k]*t),l=Math.hypot(...v);dirs.push(v.map(x=>x/l));}
}
dirs.push(nodes.at(-1));
const arc=new Float64Array(dirs.length);
for(let i=1;i<dirs.length;i++)arc[i]=arc[i-1]+manifest.radiusM*Math.hypot(...dirs[i].map((v,k)=>v-dirs[i-1][k]));
const indexAt=s=>{let best=0;for(let i=1;i<arc.length;i++)if(Math.abs(arc[i]-s)<Math.abs(arc[best]-s))best=i;return best;};
const points=[{name:'source',index:indexAt(report.sourceExitM),key:candidate.sourceKey,kind:1,landSign:1},
    {name:'destination',index:indexAt(report.targetStartM),key:candidate.targetKey,kind:candidate.target===0?2:1,landSign:-1}];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const norm=a=>{const n=Math.hypot(...a);if(!(n>0))throw new Error('Degenerate direction');return a.map(v=>v/n);};
const browser=await launchTerrainLab();
try{
    const page=await browser.newPage();page.setDefaultTimeout(300000);
    await page.goto(new URL('probe.html',labUrl).href);
    const info=await page.evaluate(async()=>{
        const {createValleySampler}=await import('/valley_lab/sample.js');const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        const sampler=await createValleySampler(await adapter.requestDevice());
        window.sampleFineMouth=async({centre,directions})=>{
            const previous=sampler.lakeSurveyStats();sampler.prepareArea(centre,128);
            if((sampler.lakeSurveyStats().evictedRecent??0)!==(previous.evictedRecent??0))throw new Error('Lake table evicted records');
            const n=directions.length/4,h=new Float32Array(n),kind=new Uint8Array(n),owner=new Array(n).fill(null),keys=new Map(sampler.lakeRecordKeys());
            for(let first=0;first<n;first+=4096){const last=Math.min(n,first+4096),v=await sampler.read(new Float32Array(directions.slice(first*4,last*4)));
                for(let i=first;i<last;i++){const k=(i-first)*13,raw=v[k],auth=v[k+1],level=v[k+2],rel=v[k+3],slot=v[k+4];
                    const sea=auth<=sampler.seaLevel,wet=!sea&&slot>=0&&rel<1&&auth<level;
                    if(sea||wet){kind[i]=sea?2:1;h[i]=auth;if(wet){owner[i]=keys.get(slot);if(owner[i]===undefined)throw new Error('Unknown lake record');}}
                    else{const t=Math.max(0,Math.min(1,(rel-1.02)/.22)),shore=slot>=0?1-t*t*(3-2*t):0;h[i]=raw*(1-shore)+auth*shore;}}
            }return {h:Array.from(h),kind:Array.from(kind),owner};
        };
        return {radius:sampler.radius,seaLevel:sampler.seaLevel,worldFingerprint:sampler.worldFingerprint};
    });
    if(info.radius!==manifest.radiusM||info.seaLevel!==manifest.seaLevelM||info.worldFingerprint!==manifest.worldFingerprint)throw new Error('World mismatch');
    const n=193,half=(n-1)/2,edgeDistance=(n-1)*spacing*.4,results=[];
    for(const point of points){
        const c=dirs[point.index],before=dirs[Math.max(0,point.index-1)],after=dirs[Math.min(dirs.length-1,point.index+1)];
        let t=after.map((v,k)=>v-before[k]);const radial=t.reduce((a,v,k)=>a+v*c[k],0);t=norm(t.map((v,k)=>v-radial*c[k]));
        const side=norm(cross(c,t)),directions=new Float32Array(n*n*4);
        for(let y=0;y<n;y++)for(let x=0;x<n;x++){const along=(x-half)*spacing,across=(y-half)*spacing,
            d=norm(c.map((v,k)=>v+(t[k]*along+side[k]*across)/info.radius)),i=(y*n+x)*4;
            directions[i]=d[0];directions[i+1]=d[1];directions[i+2]=d[2];}
        const sampled=await page.evaluate(x=>window.sampleFineMouth(x),{centre:c,directions:Array.from(directions)});
        const wet=Uint8Array.from(sampled.kind,k=>k?1:0),distance=distanceToMask(wet,n,n,spacing),delta=new Float64Array(n*n),stage=new Float64Array(n*n),fieldWet=new Uint8Array(n*n);
        for(let i=0;i<distance.length;i++)distance[i]=Math.max(0,distance[i]-spacing/2);
        for(let i=0;i<wet.length;i++){const d=directions.subarray(i*4,i*4+3),v=sampleRiverField(pages,layout,d);
            if(v.found){delta[i]=v.delta;stage[i]=v.W;fieldWet[i]=v.sdf>0?1:0;}}
        const source=new Uint8Array(wet.length);for(let i=0;i<wet.length;i++)if(sampled.kind[i]===point.kind&&(point.kind===2||sampled.owner[i]===point.key))source[i]=1;
        const seeds=source.reduce((a,b)=>a+b,0),trials=[];
        for(const depth of [0,.02])for(const reach of [0,.125,.25,.5,1,2,4]){
            const mask=new Uint8Array(wet.length);let channel=0,landEdge=0;
            for(let i=0;i<mask.length;i++){
                if(wet[i])mask[i]=1;
                else if(fieldWet[i]){const weight=reach===0?1:Math.min(1,distance[i]/reach);
                    if(sampled.h[i]+delta[i]*weight<stage[i]-depth){mask[i]=1;channel++;
                        const x=i%n,y=Math.floor(i/n),along=(x-half)*spacing,across=(y-half)*spacing;
                        if(point.landSign*along>=edgeDistance&&Math.abs(across)<=edgeDistance*.8)landEdge++;}}
            }
            const seen=new Uint8Array(mask.length),queue=new Int32Array(mask.length);let head=0,tail=0,connected=false;
            for(let i=0;i<mask.length;i++)if(source[i]&&mask[i]){seen[i]=1;queue[tail++]=i;}
            while(head<tail){const i=queue[head++],x=i%n,y=Math.floor(i/n),along=(x-half)*spacing,across=(y-half)*spacing;
                if(!wet[i]&&point.landSign*along>=edgeDistance&&Math.abs(across)<=edgeDistance*.8)connected=true;
                for(const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]){const xx=x+dx,yy=y+dy;if(xx<0||yy<0||xx>=n||yy>=n)continue;
                    const j=yy*n+xx;if(mask[j]&&!seen[j]){seen[j]=1;queue[tail++]=j;}}
            }
            trials.push({minimumDepthM:depth,taperReachM:reach,sourceToLandEdgeConnected:connected,landEdgeWetPixels:landEdge,channelWetPixels:channel});
        }
        results.push({mouth:point.name,nativeWaterPixels:seeds,arcM:arc[point.index],trials});
    }
    const sourceAtEnd=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
    if(JSON.stringify(sourceSHA256)!==JSON.stringify(sourceAtEnd))throw new Error('Source changed during fine mouth sampling');
    const result={scope:'sampled mouth diagnostic, hypothetical linear taper; no field rebake, runtime shader, or complete water budget',
        candidateSource:candidate.source,worldFingerprint:manifest.worldFingerprint,inputManifestSHA256:sha(manifestBytes),candidateSHA256:sha(candidateBytes),
        fieldReportSHA256:sha(await readFile(join(fieldDir,'report.json'))),sourceSHA256,spacingM:spacing,windowWidthM:(n-1)*spacing,results};
    await writeFile(output,JSON.stringify(result,null,2),{flag:'wx'});console.log(JSON.stringify(result,null,2));
}finally{await browser.close();}
