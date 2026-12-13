// core/diagnostics/worldDiagnostics.js
//
// Lake, water, time and regional-terrain helpers for the browser console, and
// runFastFlightTestMatrix (moved from planet/index.html). getGameEngine() reads
// the page's current engine each time a helper runs.

export function installWorldDiagnostics(getGameEngine) {
    window.lakeHeightDiag = (lakeIndex = 0) => getGameEngine()?.debugLakeHeightProbe?.(lakeIndex) ?? Promise.resolve(null);
    window.lakeReport = () => getGameEngine()?.renderer?.lakeWaterSystem?.getDebugPlacementReport?.() ?? null;
    window.flyToLake = (readyIndex = 0, hoverAltitudeM = 60) => getGameEngine()?.debugFlyToLake?.(readyIndex, hoverAltitudeM) ?? null;

    // Water graph (core/world/hydrology/WaterService.js, terrain.waterGraph).
    window.qtDiag.water = {
        stats() { const s = getGameEngine()?.waterSummary?.() ?? null; console.info('[Water]', s); return s; },
        near(count = 10) { const rows = getGameEngine()?.waterLakesNear?.(count) ?? []; console.table(rows); return rows; },
        goto(lakeId, hoverAltitudeM = 300) { return getGameEngine()?.gotoWaterLake?.(lakeId, hoverAltitudeM) ?? null; },
        refine(lakeId) { return getGameEngine()?.waterService?.refineLake?.(lakeId) ?? Promise.resolve(null); },
        clearCache() { return getGameEngine()?.waterService?.clearCache?.() ?? Promise.resolve(false); },
        tint(mode = 1) { return getGameEngine()?.setWaterDebugMode?.(mode) ?? null; },
        look(look = {}) { const r = getGameEngine()?.setWaterLook?.(look) ?? null; console.info('[Water] look', r); return r; },
        nearMesh(near = true) { const r = getGameEngine()?.setWaterNear?.(near) ?? null; console.info('[Water] near', r); return r; },
        whitewater(on) { const r = getGameEngine()?.setWhitewater?.(on) ?? null; console.info('[Water] whitewater', r); return r; },
        // Rocks in the near simulation: 'steer', 'wall' or 'drag' (WhitewaterSim.js rockMode; also Y, ?rocks=).
        rocks(mode) { const w = getGameEngine()?.whitewater; if (!w) return null; const r = mode ? w.setRockMode(mode) : w.config.rockMode; console.info('[Water] rocks', r); return r; },
        carve() { const r = getGameEngine()?.waterCarveStatus?.() ?? null; console.info('[Water] carve', r); return r; },
    };

    // Copy an existing useful view between baseline and regional preview.
    // This keeps live comparisons at the same pose without teleporting
    // the reviewer to a different part of the planet.
    // Debug: the day-night cycle (also the T key).
    window.qtDiag.time = {
        freeze() { return getGameEngine()?.setDayNightFrozen(true); },
        resume() { return getGameEngine()?.setDayNightFrozen(false); },
        toggle() { return getGameEngine()?.setDayNightFrozen(); },
        get frozen() { return getGameEngine()?.gameTime?.frozen ?? false; },
    };

    window.qtDiag.regional = {
        daylight(enabled = true) {
            const s=getGameEngine()?.starSystem,body=s?.currentBody;
            const basin=getGameEngine()?.renderer?.quadtreeTileManager?.tileStreamer?.terrainGenerator?.regionalTerrain?.basinPlan?.basins?.[0];
            if(!body||!basin) throw new Error('Regional basin and star system are not ready');
            if(!enabled) {
                if(this._savedLighting) Object.assign(s,this._savedLighting.system);
                if(this._savedLighting) body.currentRotation=this._savedLighting.rotation;
                this._savedLighting=null;
                return {restored:true};
            }
            this._savedLighting??={system:{paused:s.paused,useGameTimeRotation:s.useGameTimeRotation},rotation:body.currentRotation};
            s.paused=true;s.useGameTimeRotation=false;
            let best=Infinity,rotation=0,dot=0;
            for(let i=0;i<720;i++) {
                body.currentRotation=i*Math.PI*2/720;
                const d=body.getStarDirection(s.primaryStar).direction,c=basin.centre;
                const h=d.x*c[0]+d.y*c[1]+d.z*c[2],score=Math.abs(h-0.75);
                if(score<best) {best=score;rotation=body.currentRotation;dot=h;}
            }
            body.currentRotation=rotation;
            return {rotation,sunUpDot:dot,paused:true};
        },
        basin(altitudeM = null, backM = null) {
            const lake=getGameEngine()?.waterService?.lakes?.[0];
            if(!lake?.frame) throw new Error('Regional basin is not ready');
            const R=getGameEngine().planetConfig.radius,origin=getGameEngine().planetConfig.origin??{x:0,y:0,z:0};
            const {c,e2}=lake.frame,pose=this.camera(),axes=['x','y','z'],reach=lake.frame.spacing*16*1.8;
            for(let i=0;i<3;i++) {
                pose.position[axes[i]]=origin[axes[i]]+c[i]*(R+lake.level+(altitudeM??reach))-e2[i]*(backM??reach);
                pose.target[axes[i]]=origin[axes[i]]+c[i]*(R+lake.level);
                pose.up[axes[i]]=c[i];
            }
            return this.useCamera(pose);
        },
        river(fraction = .5, altitudeM = 200, backM = 350, index = null) {
            // Lake-cell rivers (the default terrain): the one nearest the camera,
            // or recs[index]; otherwise the regional plan's first river.
            const recs=[...(getGameEngine()?.waterService?._lakeCells ? getGameEngine().waterService.riverRecs?.values?.() ?? [] : [])];
            let rec=getGameEngine()?.terrainGenerator?.regionalTerrain?.drainagePlan?.rivers?.[0];
            if(recs.length) {
                const c=getGameEngine().camera.position,o0=getGameEngine().planetConfig.origin??{x:0,y:0,z:0};
                const v=[c.x-o0.x,c.y-o0.y,c.z-o0.z],l=Math.hypot(...v)||1;
                const mid=r=>{const k=Math.floor(r.points.length/r.stride/2)*r.stride;return (r.points[k]*v[0]+r.points[k+1]*v[1]+r.points[k+2]*v[2])/l;};
                rec=index!=null?recs[index]:recs.reduce((a,b)=>mid(b)>mid(a)?b:a);
                console.log(`[qtDiag] river ${rec?.id} of ${recs.length} lake-cell rivers`);
            }
            if(!rec) throw new Error('No river is ready');
            const stride=rec.stride,k=Math.round(Math.min(1,Math.max(0,fraction))*(rec.points.length/stride-1)),offset=k*stride;
            const d=Array.from(rec.points.slice(offset,offset+3)),h=rec.points[offset+3];
            const next=Math.min(k+1,rec.points.length/stride-1),prev=Math.max(0,k-1);
            const along=d.map((_,i)=>rec.points[next*stride+i]-rec.points[prev*stride+i]);
            const length=Math.hypot(...along),direction=along.map(v=>v/length);
            const R=getGameEngine().planetConfig.radius,o=getGameEngine().planetConfig.origin??{x:0,y:0,z:0};
            const pose=this.camera(),axes=['x','y','z'];
            axes.forEach((a,i)=>{
                pose.position[a]=o[a]+d[i]*(R+h+altitudeM)-direction[i]*backM;
                pose.target[a]=o[a]+d[i]*(R+h);pose.up[a]=d[i];
            });
            return this.useCamera(pose);
        },
        camera() {
            const c = getGameEngine()?.camera;
            return c ? { position: { ...c.position }, target: { ...c.target }, up: { ...c.up }, fov: c.fov } : null;
        },
        useCamera(pose) {
            const c = getGameEngine()?.camera;
            if (!c) throw new Error('Camera is not ready');
            for (const key of ['position', 'target', 'up']) {
                if (!pose?.[key] || !['x', 'y', 'z'].every(axis => Number.isFinite(pose[key][axis]))) {
                    throw new Error(`Invalid camera ${key}`);
                }
            }
            if (!Number.isFinite(pose.fov) || pose.fov <= 0 || pose.fov >= 180) throw new Error('Invalid camera fov');
            getGameEngine().cameraMode = 'manual';
            c.unfollow();
            c.setPosition(pose.position.x, pose.position.y, pose.position.z);
            c.lookAt(pose.target.x, pose.target.y, pose.target.z);
            c.up = { ...pose.up };
            c.fov = pose.fov;
            return this.camera();
        },
    };

    // Phase 0 test matrix (SphereCraft_Optimization_Implementation_Plan.md
    // §0.5): drives the manual free camera through the six standard
    // scenarios via the same key-state the real input handler reads
    // (gameEngine.inputManager.keys), so each phase exercises the real
    // per-frame update/traversal/feedback/generation path — not a bypass.
    // Each phase's TileStreamer pressure window is consumed fresh, so
    // the returned report is per-phase, not cumulative. Run before and
    // after a change and diff the two reports (see console.table output).
    window.runFastFlightTestMatrix = async ({ phaseMs = 4000 } = {}) => {
        const streamer = getGameEngine()?.renderer?.quadtreeTileManager?.tileStreamer;
        if (!streamer) {
            console.warn('[FastFlightMatrix] tileStreamer not ready yet');
            return null;
        }
        if (getGameEngine().cameraMode !== 'manual') {
            getGameEngine().toggleCameraMode();
            if (getGameEngine().cameraMode !== 'manual') getGameEngine().toggleCameraMode();
        }
        const keys = getGameEngine().inputManager.keys;
        const setKeys = (codes) => {
            keys.clear();
            for (const c of codes) keys.add(c);
        };
        const runPhase = async (name, codes) => {
            setKeys(codes);
            streamer.consumePressureWindow(); // discard carry-over from the previous phase
            await new Promise(r => setTimeout(r, phaseMs));
            const p = streamer.consumePressureWindow();
            return {
                phase: name,
                p50: p.stageLatency.requestToResident.p50.toFixed(0),
                p95: p.stageLatency.requestToResident.p95.toFixed(0),
                p99: p.stageLatency.requestToResident.p99.toFixed(0),
                gpuFencesMax: p.gpuFencesMax,
                tilesStarted: p.tilesStarted,
                queueDepthEnd: p.generationQueueDepth,
                queueCapacity: p.generationQueueCapacity,
                queueDropped: p.queueDropped,
                queueReplaced: p.queueReplaced,
                queueRejected: p.queueRejected,
                requestAmplification: p.requestAmplification !== null ? p.requestAmplification.toFixed(2) : 'n/a',
                wastedGenerations: p.wastedGenerations,
                computeSubmissions: p.computeSubmissions,
                copyOperations: p.copyOperations,
                gpuBackpressureSkips: p.gpuBackpressureSkips
            };
        };

        const report = [];
        report.push(await runPhase('A stationary', []));
        report.push(await runPhase('B slow', ['KeyW']));
        report.push(await runPhase('C fast', ['KeyW', 'ShiftLeft']));
        report.push(await runPhase('D reverse', ['KeyS', 'ShiftLeft']));
        report.push(await runPhase('E turn-while-fast', ['KeyW', 'KeyA', 'ShiftLeft']));
        report.push(await runPhase('F stop', []));

        console.table(report);
        return report;
    };
}

/**
 * The scripted camera of ?regionalView=basin|river|flow: once the regional water is
 * ready, set daylight and fly to the view (window.qtDiag.regional). Returns a per-frame
 * step that returns true when it has run, or null without a view.
 */
export function createRegionalViewScript(regionalView, params) {
    if (!regionalView) return null;
    return gameEngine => {
        if (!(gameEngine.isInitialLoadComplete()&&gameEngine.waterService?.state==='ready'
            &&gameEngine.waterService.lakes.length&&gameEngine.terrainGenerator.regionalTerrain?.basinPlan?.basins?.length)) return false;
        window.qtDiag.regional.daylight();
        if(regionalView==='basin')window.qtDiag.regional.basin(1000,700);
        else if(regionalView==='river')window.qtDiag.regional.river(.205,65,90);
        else if(regionalView==='flow') {
            const mountain=params.get('regionalWhitewater')==='1';
            window.qtDiag.regional.river(.45,mountain?40:5,mountain?25:35);
        }
        return true;
    };
}
