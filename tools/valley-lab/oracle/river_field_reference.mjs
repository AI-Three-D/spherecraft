// Exercise the real paged terrain/water field with the canonical teacher's
// floor and centreline. This is an offline comparison in the lab.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { RIVER_FIELD, bakeRiverField, riverFieldLayout,
    sampleRiverField, fieldCoords, pageKey, riverFieldPageDirections } from '../../../core/world/water/riverField.js';

const [folder, ...flags] = process.argv.slice(2);
const sharedBedGrade = flags.includes('--shared-bed-grade');
const receiverGrade = flags.includes('--receiver-grade') || sharedBedGrade;
const auditGrade = flags.includes('--audit-grade') || receiverGrade;
const recoverThinBed = flags.includes('--recover-thin-bed');
const variants = flags.filter(flag => flag !== '--audit-grade' && flag !== '--recover-thin-bed');
const outputSeries = {
    '--narrow-blur': 'narrowBlurBed',
    '--receiver-grade': 'receiverGradeBed',
    '--shared-bed-grade': 'sharedBedGrade',
};
if (!folder || variants.some(flag => !Object.hasOwn(outputSeries, flag)) || variants.length > 1) {
    throw new Error('Usage: river_field_reference.mjs WATERSHED_TEACHER_OUTPUT ' +
        '[--narrow-blur | --receiver-grade | --shared-bed-grade] [--audit-grade] [--recover-thin-bed]');
}
const narrowBlur = variants.length > 0;
const [metadata, profile] = await Promise.all(['metrics.json', 'stations.json'].map(async name =>
    JSON.parse(await readFile(join(folder, name), 'utf8'))));
const { radius: R, lat: latitude, lon: longitude } = profile.site;
const { size, spacing } = metadata.fieldGround;
const base = metadata.fieldRenderBase ?? 'proto';
const ground = await readFile(join(folder, 'naturalForField.f32'));
if (ground.length !== size * size * 2 * 4) throw new Error('The floodplain grid has the wrong size.');
const field = new Float32Array(ground.buffer, ground.byteOffset, ground.byteLength / 4);
const half = (size - 1) / 2;
const [lat, lon] = [latitude, longitude].map(a => Math.PI * a / 180);
const centre = [Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)];
const east = [-Math.sin(lon), 0, Math.cos(lon)];
const south = [Math.sin(lat) * Math.cos(lon), -Math.cos(lat), Math.sin(lat) * Math.sin(lon)];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function direction(y, x) {
    const vector = centre.map((c, k) => c + (east[k] * x + south[k] * y) / R);
    const len = Math.hypot(...vector);
    return vector.map(v => v / len);
}

function probe(dir) {
    const inverse = R / (spacing * dot(centre, dir));
    const x = Math.max(0, Math.min(size - 1, dot(east, dir) * inverse + half));
    const y = Math.max(0, Math.min(size - 1, dot(south, dir) * inverse + half));
    return [x, y];
}

function heightAt(dir) {
    const [x, y] = probe(dir);
    const i = Math.min(Math.floor(x), size - 2), j = Math.min(Math.floor(y), size - 2);
    const u = x - i, v = y - j;
    const a = (j * size + i) * 2, b = a + size * 2;
    const height = ((1 - u) * field[a] + u * field[a + 2]) * (1 - v) + ((1 - u) * field[b] + u * field[b + 2]) * v;
    const level = field[(Math.round(y) * size + Math.round(x)) * 2 + 1];
    if (level <= -1e8) return height;
    const depth = offset => field[offset + 1] === level ? Math.max(0, level - field[offset]) : 0;
    const wetDepth = ((1 - u) * depth(a) + u * depth(a + 2)) * (1 - v) +
        ((1 - u) * depth(b) + u * depth(b + 2)) * v;
    return Math.min(height, level - wetDepth);
}

function lakeAt(dir) {
    const [x, y] = probe(dir);
    const level = field[(Math.round(y) * size + Math.round(x)) * 2 + 1];
    return level > -1e8 ? { level } : null;
}

function lakeCandidateAt(dir) {
    const [x, y] = probe(dir).map(Math.round);
    const level = field[(y * size + x) * 2 + 1];
    // The source mask has discrete sample support. Ask the field bake to
    // test each texel near water instead of extending a wet block centre.
    if (level > -1e8) return { level, inside: 1 };
    const radius = Math.ceil(10 / spacing);
    for (let j = Math.max(0, y-radius); j <= Math.min(size-1, y+radius); j++) {
        for (let i = Math.max(0, x-radius); i <= Math.min(size-1, x+radius); i++) {
            const candidate = field[(j * size + i) * 2 + 1];
            if (candidate > -1e8) return { level: candidate, inside: -1 };
        }
    }
    return null;
}

// Clip to the lab's rendering extent. Leave a halo so the production
// field's open-end taper does not affect the measured interior.
const inWindow = ([y, x]) => Math.max(Math.abs(x), Math.abs(y)) < half * spacing - 280;
const stride = 13;
function makeRiver(reach, i) {
    const first = reach.path.findIndex(inWindow);
    const last = reach.surveyedOutlet ? reach.path.length - 1 : reach.path.findLastIndex(inWindow);
    if (first === -1 || last - first < 2) return null;
    const n = last - first + 1;
    const points = new Float32Array(n * stride);
    const arc = new Float64Array(n);
    const levels = new Float64Array(n);
    for (let j = 0; j < n; j++) {
        const s = first + j, at = j * stride;
        points.set(direction(...reach.path[s]), at);
        levels[j] = reach.stage[s];
        points[at + 3] = levels[j];
        points[at + 4] = reach.half_water[s];
        points[at + 5] = reach.depth[s];
        points[at + 9] = lakeAt(points.subarray(at, at + 3)) ? -1 : 0;
        if (j) arc[j] = arc[j - 1] + Math.hypot(reach.path[s][0] - reach.path[s - 1][0],
            reach.path[s][1] - reach.path[s - 1][1]);
    }
    const atReceiver = last === reach.path.length - 1 && (reach.join != null || reach.receiverStage != null);
    const kind = i === 0 ? 'trunk' : reach.parentRoute ? 'planet inflow' : reach.outletId != null ? 'lake outlet' : 'tributary';
    const destLevel = last === reach.path.length - 1 ? (reach.destLevel ?? null) : null;
    return { rec: { points, stride }, arc, levels, rid: 47 + i, srcLevel: first === 0 ? (reach.srcLevel ?? null) : null,
        destLevel, heldDestination: destLevel != null, surveyedOutlet: reach.surveyedOutlet === true,
        join: atReceiver || (i > 0 && last === reach.path.length - 1), kind, outletId: reach.outletId,
        joinsTrunk: atReceiver && reach.join != null, receiverOutletId: atReceiver ? reach.receiverOutletId : null,
        reachId: reach.reachId, receiverReachId: atReceiver ? reach.receiverReachId : null,
        parentInletCell: reach.parentInletCell, receiverParentInlet: atReceiver ? reach.receiverParentInlet : null,
        joinsParent: atReceiver && reach.receiverParent === true };
}
const options = { ...RIVER_FIELD, meanderAmp: 0, widenRiver: 1, widenReach: 1, widenMax: 1 };
if (narrowBlur) Object.assign(options, { blurM: .68, blurFromM: 1.9 });
const layout = riverFieldLayout(R, options);
const curves = [profile, ...(profile.feeders ?? []).filter(reach => reach.drawsWater !== false)];
const rivers = curves.map(makeRiver);
if (!rivers[0]) throw new Error('The station file contains no in-domain trunk.');
const start = performance.now();
const runBake = () => bakeRiverField({
    rivers: rivers.filter(Boolean), L: layout, o: options, lakeAt: lakeCandidateAt, debug: auditGrade,
    sampleNatural: dirs => {
        const result = new Float32Array(dirs.length / 4);
        for (let i = 0; i < result.length; i++) result[i] = heightAt(dirs.subarray(4 * i, 4 * i + 3));
        return result;
    },
});
let baked = await runBake();
let debugSlots = auditGrade ? new Map(baked.keys.map((key, index) => [key, index])) : null;

function nearestStation(entry, dir) {
    const [x, y] = entry.plane.toPlane(dir);
    const { S } = entry;
    let station = -1, distance = Infinity;
    for (let i = 0; i < S.m; i++) {
        const square = (S.x[i] - x)**2 + (S.y[i] - y)**2;
        if (square < distance) { distance = square; station = i; }
    }
    return { station, distance: Math.sqrt(distance) };
}

function lowerReceivingBed(river, station, oldStage, newStage, approach) {
    let limit = Infinity;
    for (let i = 0; i < river.arc.length; i++) {
        const distance = river.arc[i] - station;
        const t = Math.min(1, Math.max(0, 1 + distance / approach));
        if (t > 0) limit = Math.min(limit, oldStage + (newStage - oldStage) * t*t*(3 - 2*t));
        const stage = Math.min(river.levels[i], limit);
        river.rec.points[i * stride + 3] += stage - river.levels[i];
        river.levels[i] = stage;
    }
}

function bindReceiverGrades() {
    const outlets = new Map(rivers.filter(river => river?.outletId != null).map(river => [river.outletId, river.rid]));
    const reaches = new Map(rivers.filter(river => river?.reachId != null).map(river => [river.reachId, river.rid]));
    const parents = rivers.filter(river => river?.kind === 'planet inflow');
    const parentInlets = new Map(parents.map(river => [river.parentInletCell, river.rid]));
    const prepared = new Map(baked.prepared.map(entry => [entry.S.rid, entry]));
    const changes = [];
    for (const river of rivers) {
        if (!river?.join || river.heldDestination) continue;
        const parentId = river.receiverParentInlet == null ? parents[0]?.rid : parentInlets.get(river.receiverParentInlet);
        const receiverId = river.joinsParent ? parentId : river.joinsTrunk ? rivers[0].rid :
            reaches.get(river.receiverReachId) ?? outlets.get(river.receiverOutletId);
        const receiver = prepared.get(receiverId);
        const entry = prepared.get(river.rid);
        if (!receiver || !entry) continue;
        const end = river.rec.points.subarray(river.rec.points.length - stride, river.rec.points.length - stride + 3);
        const { station, distance } = nearestStation(receiver, end);
        if (distance > Math.max(receiver.S.hwL[station], receiver.S.hwR[station])) continue;
        const target = receiver.S.W[station];
        const { S } = entry;
        const endStage = Math.min(S.W[S.m - 1], river.maximumTerminalStage ?? Infinity);
        const increase = target - endStage;
        const neighborGrade = river.receiverReachId != null || river.receiverOutletId != null;
        if (sharedBedGrade && (river.joinsParent || neighborGrade) && increase < -.03) {
            // Bring the tributary down to the receiving river before their
            // wet widths overlap, keeping the surveyed receiving grade.
            const lead = Math.max(40, 2 * (S.hw[S.m - 1] + receiver.S.hw[station]));
            const approach = Math.max(140, 85 * -increase);
            lowerReceivingBed(river, S.s[S.m - 1] - lead, endStage, target, approach);
            river.destLevel = target;
            river.maximumTerminalStage = target;
            changes.push({ rid: river.rid, receiverRid: receiver.S.rid, receiverStageM: target,
                loweredApproachM: -increase, approachM: approach });
            continue;
        }
        const backwaterStart = S.W.findIndex(level => level < target - .02);
        const backwaterM = backwaterStart < 0 ? 0 : S.s[S.m - 1] - S.s[backwaterStart];
        const planetJunction = river.kind === 'planet inflow' && river.joinsParent;
        const excavation = planetJunction ? (metadata.runArguments?.parent_cut_limit ?? 5.) / 2 : 2.5;
        if (increase <= .03 || increase > excavation) continue;
        if (river.srcLevel !== null && river.srcLevel < target) continue;
        if (backwaterM > 170. || target > (river.maximumTerminalStage ?? Infinity) + .03) {
            if (!sharedBedGrade) continue;
            const receivingRiver = rivers.find(r => r?.rid === receiver.S.rid);
            const at = receiver.S.s[station];
            const sharedWidth = S.hw[S.m-1] + receiver.S.hw[station];
            const upstream = Math.max(96, (planetJunction ? 2 : 1) * sharedWidth + 64);
            if (at < upstream || (receivingRiver.heldDestination && receivingRiver.destLevel > endStage)) continue;
            const lead = planetJunction ? Math.max(18, sharedWidth) : 18;
            lowerReceivingBed(receivingRiver, at - lead, target, endStage, upstream);
            // A lower bed at this junction constrains the receiver's own
            // downstream outlet. Carry that grade through the next solve.
            receivingRiver.maximumTerminalStage = Math.min(receivingRiver.maximumTerminalStage ?? Infinity, endStage);
            if (!receivingRiver.heldDestination && receivingRiver.destLevel > endStage) receivingRiver.destLevel = null;
            river.destLevel = endStage;
            changes.push({ rid: river.rid, receiverRid: receiver.S.rid, receiverStageM: endStage,
                loweredReceiverM: increase, backwaterM });
            continue;
        }
        river.destLevel = target;
        changes.push({ rid: river.rid, receiverRid: receiver.S.rid, receiverStageM: target,
            raisedStageM: increase, backwaterM });
    }
    return changes;
}

function stageSources(dir, rid, arc) {
    if (!debugSlots) return {};
    const { face, x, y } = fieldCoords(dir, layout);
    const i = Math.floor(x), j = Math.floor(y), { P } = layout;
    const pi = Math.floor(i/P), pj = Math.floor(j/P);
    const slot = debugSlots.get(pageKey(face, pi, pj, layout));
    const at = slot * P * P + (j - pj * P) * P + i - pi * P;
    const owner = baked.prepared[baked.owner[at]];
    const own = baked.prepared.find(entry => entry.S.rid === rid)?.S;
    return { ownerRid: owner?.S.rid, texelStageM: baked.level[at],
        ownStageM: own?.W[Math.min(own.m - 1, Math.round(arc / own.ds))],
        ...(Number.isFinite(baked.lakeLevel[at]) ? { authoredLakeStageM: baked.lakeLevel[at] } : {}) };
}
async function renderBakedField(source, target) {
    const control = metadata.series[source];
    const original = await readFile(join(folder, source + '.f32'));
    const scan = new Float32Array(original.buffer, original.byteOffset, original.byteLength / 4);
    const { size: renderSize, spacing: pitch, originSouthEastM = [0, 0] } = control.render;
    if (scan.length !== renderSize * renderSize * 5) throw new Error('The render grid has the wrong size.');
    const radius = (renderSize - 1) / 2;
    let wet = 0, violations = 0, minDelta = 0;
    for (let j = 0; j < renderSize; j++) for (let i = 0; i < renderSize; i++) {
        const dir = direction(originSouthEastM[0] + (j - radius) * pitch, originSouthEastM[1] + (i - radius) * pitch);
        const at = (j * renderSize + i) * 5;
        const lake = lakeAt(dir);
        scan[at] = heightAt(dir);
        scan[at + 1] = lake?.level ?? -1e9;
        if (lake) continue;
        const value = sampleRiverField(baked.pages, layout, dir);
        if (!value.found) continue;
        scan[at] += value.delta;
        minDelta = Math.min(minDelta, value.delta);
        if (value.sdf > 0 && value.W > scan[at]) {
            scan[at + 1] = value.W;
            wet++;
        }
        if (value.sdf > .4 && value.W < scan[at] - .04) violations++;
    }
    metadata.series[target] = { ...control };
    await writeFile(join(folder, target + '.f32'), original);
    return { wetRenderSamples: wet, seamProbeWaterOverDryGround: violations, deepestLocalCutM: -minDelta };
}
function auditCrossSection(dir, left, right, halfWidth) {
    const [x, y] = probe(dir).map(value => (value - half) * spacing);
    const [ax, ay] = probe(left), [bx, by] = probe(right);
    const length = Math.hypot(bx - ax, by - ay);
    const nx = (by - ay) / length, ny = (ax - bx) / length;
    const span = Math.min(9, halfWidth);
    const count = Math.max(1, Math.ceil(span / options.texelM));
    const section = [];
    let maxChannelDistance = -Infinity, maxChannelDepth = -Infinity;
    for (let i = -count; i <= count; i++) {
        const offset = i * span / count;
        const px = x + offset * nx, py = y + offset * ny;
        const at = direction(py, px);
        const level = lakeAt(at)?.level;
        const river = sampleRiverField(baked.pages, layout, at);
        const height = heightAt(at) + (level === undefined ? river.delta : 0);
        const stage = level ?? (river.sdf > 0 ? river.W : -Infinity);
        maxChannelDistance = Math.max(maxChannelDistance, river.sdf);
        maxChannelDepth = Math.max(maxChannelDepth, stage - height);
        if (stage - height > .02) section.push({ x: px, y: py, stage });
    }
    return { section, maxChannelDistance, maxChannelDepth };
}

function auditDryBanks(dir, left, right, halfWidth, stats) {
    const [x, y] = probe(dir).map(value => (value - half) * spacing);
    const [ax, ay] = probe(left), [bx, by] = probe(right);
    const length = Math.hypot(bx - ax, by - ay);
    const nx = (by - ay) / length, ny = (ax - bx) / length;
    const limit = Math.tan(35 * Math.PI / 180);
    for (const side of [-1, 1]) {
        let inner;
        for (const offset of [2, 6, 14, 30]) {
            const distance = (halfWidth + offset) * side;
            const at = direction(y + distance * ny, x + distance * nx);
            const native = heightAt(at);
            const river = sampleRiverField(baked.pages, layout, at);
            const height = native + river.delta;
            const dry = !lakeAt(at) && !(river.sdf > 0 && river.W > height);
            if (dry && inner?.dry) {
                const span = offset - inner.offset;
                const before = Math.abs(native - inner.native) / span > limit;
                const after = Math.abs(height - inner.height) / span > limit;
                stats.drySegments++;
                if (before) stats.steepBeforeBed++;
                if (after) stats.steepAfterBed++;
                if (after && !before) stats.newSteepSegments++;
            }
            inner = { offset, native, height, dry };
        }
    }
}

function followCourse(previous, section, allowUphill) {
    return section.filter(b => previous.some(a =>
        Math.hypot(a.x - b.x, a.y - b.y) <= 1.8 * options.texelM &&
        (allowUphill || b.stage <= a.stage + .04)));
}

function verifyRiver({ rec: { points }, arc, levels, join, srcLevel, rid, kind, outletId }) {
    let tested = 0, dry = 0, rises = 0, previous = Infinity, maximumLoss = 0, lostStages = 0, dryMouth = 0;
    let maxLossAt = null;
    const dryProbes = [], uphillProbes = [], dryCauses = { missingPage: 0, outsideChannel: 0, aboveWater: 0 };
    const corridor = { drySections: 0, disconnectedSections: 0, uphillBarriers: 0, examples: [] };
    const thinBed = [];
    const bankSlopes = { drySegments: 0, steepBeforeBed: 0, steepAfterBed: 0, newSteepSegments: 0 };
    let available = [], downhill = [];
    const limit = arc.at(-1) - (join ? 0 : 170);
    const firstTest = srcLevel === null ? 70 : 0;
    const count = Math.max(1, Math.ceil((limit - firstTest) / options.texelM));
    for (let i = 0, j = 0; i <= count && limit > firstTest; i++) {
        const s = firstTest + (limit - firstTest) * i / count;
        while (j < arc.length - 2 && arc[j + 1] < s) j++;
        const fraction = (s - arc[j]) / (arc[j + 1] - arc[j]);
        const left = points.subarray(j * stride, j * stride + 3);
        const right = points.subarray((j + 1) * stride, (j + 1) * stride + 3);
        const dir = [0, 1, 2].map(k => left[k] * (1 - fraction) + right[k] * fraction);
        const unit = Math.hypot(...dir);
        for (let k = 0; k < 3; k++) dir[k] /= unit;
        const z = sampleRiverField(baked.pages, layout, dir);
        const h = heightAt(dir) + z.delta;
        const lake = lakeAt(dir);
        const stage = lake && lake.level > h ? lake.level : z.sdf > 0 && z.W > h ? z.W : NaN;
        const width = points[j * stride + 4] * (1 - fraction) + points[(j + 1) * stride + 4] * fraction;
        const { section, maxChannelDistance, maxChannelDepth } = auditCrossSection(dir, left, right, width);
        if (i % 8 === 0) auditDryBanks(dir, left, right, width, bankSlopes);
        const linked = available.length ? followCourse(available, section, true) : section;
        const graded = downhill.length ? followCourse(downhill, section, false) : section;
        if (!section.length) {
            corridor.drySections++;
            if (recoverThinBed && !lake && s > 22 && s < arc.at(-1) - 22 &&
                maxChannelDistance > .7 && maxChannelDepth > -.025) {
                thinBed.push(s);
            }
        }
        else if (!linked.length) corridor.disconnectedSections++;
        else if (!graded.length) corridor.uphillBarriers++;
        if ((!linked.length || !graded.length) && corridor.examples.length < 5) {
            corridor.examples.push({ arcM: s, eastSouthM: probe(dir).map(v => (v - half) * spacing),
                connected: linked.length > 0, wetSamples: section.length,
                maxChannelDistanceM: maxChannelDistance, maxChannelDepthM: maxChannelDepth,
                ...stageSources(dir, rid, s) });
        }
        available = linked.length ? linked : section;
        downhill = graded.length ? graded : available;
        if (!Number.isFinite(stage)) {
            dry++;
            if (join && limit - s < 48) dryMouth++;
            if (!z.found) dryCauses.missingPage++;
            else if (z.sdf <= 0) dryCauses.outsideChannel++;
            else dryCauses.aboveWater++;
            if (dryProbes.length < 5) dryProbes.push({ eastSouthM: probe(dir).map(v => (v - half) * spacing),
                arcM: s, channelDistanceM: z.sdf, waterAboveBedM: z.W - h });
        } else if (stage > previous + .04) {
            rises++;
            if (uphillProbes.length < 5) uphillProbes.push({ deltaM: stage - previous, stageM: stage,
                eastSouthM: probe(dir).map(v => (v - half) * spacing), ...stageSources(dir, rid, s) });
        }
        previous = Number.isFinite(stage) ? stage : Infinity;
        if (z.found && z.W > -1e3) {
            const loss = levels[j] * (1 - fraction) + levels[j + 1] * fraction - z.W;
            if (loss > maximumLoss) {
                maximumLoss = loss;
                maxLossAt = { arcM: s, eastSouthM: probe(dir).map(v => (v - half) * spacing) };
            }
        } else {
            lostStages++;
        }
        tested++;
    }
    return { rid, kind, outletId, lengthM: arc.at(-1), tested, dry, risesOver4cm: rises,
        maxStageLossM: maximumLoss, maxLossAt,
        ...(dryProbes.length ? { dryProbes, dryCauses } : {}), ...(uphillProbes.length ? { uphillProbes } : {}),
        missingStageSamples: lostStages, corridor, bankSlopes, ...(thinBed.length ? { thinBed } : {}),
        ...(join ? { dryMouthStations: dryMouth } : {}) };
}

function deepenThinBed(river, at) {
    // Restore a shallow wet core on dry land. Limit the support to the
    // immediate neck and keep the planned water stage and width fixed.
    const { rec, arc } = river;
    for (let i = 0, nearest = 0; i < arc.length; i++) {
        while (nearest + 1 < at.length && Math.abs(at[nearest + 1] - arc[i]) < Math.abs(at[nearest] - arc[i])) nearest++;
        const distance = Math.abs(at[nearest] - arc[i]);
        const t = Math.max(0, 1 - distance / 22);
        rec.points[i * stride + 5] += .3 * t*t*(3 - 2*t);
    }
}
const receiverChanges = [];
let receiverWetDelta = 0;
for (let pass = 0; receiverGrade && pass < (sharedBedGrade ? 4 : 1); pass++) {
    const adjusted = bindReceiverGrades();
    if (!adjusted.length) break;
    receiverChanges.push(...adjusted.map(record => ({ ...record, pass: pass + 1 })));
    const oldWet = baked.wet.reduce((sum, wet) => sum + wet, 0);
    baked = await runBake();
    debugSlots = new Map(baked.keys.map((key, index) => [key, index]));
    receiverWetDelta += baked.wet.reduce((sum, wet) => sum + wet, 0) - oldWet;
}
const inspected = rivers.filter(Boolean);
let checks = inspected.map(verifyRiver);
const thinBedCorrections = [];
if (recoverThinBed) {
    for (let i = 0; i < checks.length; i++) {
        const { rid, thinBed } = checks[i];
        if (!thinBed?.length) continue;
        deepenThinBed(inspected[i], thinBed);
        thinBedCorrections.push({ rid, arcM: thinBed, maximumExtraDepthM: .3 });
    }
    if (thinBedCorrections.length) {
        baked = await runBake();
        if (auditGrade) debugSlots = new Map(baked.keys.map((key, index) => [key, index]));
        checks = inspected.map(verifyRiver);
    }
}
const pageHash = createHash('sha256');
const keyBytes = Buffer.alloc(4);
for (const [key, data] of baked.pages) {
    keyBytes.writeUInt32LE(key);
    pageHash.update(keyBytes);
    pageHash.update(data);
}
const target = outputSeries[variants[0]] ?? 'productionBed';
const rendered = await renderBakedField(base, target);
const close = Object.entries(metadata.series)
    .filter(([key, control]) => key.startsWith('comparison-') && control.render.originSouthEastM);
for (const [key] of close) await renderBakedField(key, target + '-' + key);
const report = { texelM: options.texelM, naturalPitchM: spacing, pages: baked.pages.size,
    pageSHA256: pageHash.digest('hex'), ...rendered,
    trunk: checks[0], feeders: checks.slice(1),
    ms: baked.stats.ms, totalWithResamplingMs: performance.now() - start };
if (auditGrade) {
    let largest = 0, index = 0, over16 = 0, over30 = 0;
    for (let i = 0; i < baked.delta.length; i++) {
        const cut = -baked.delta[i];
        if (cut > largest) { largest = cut; index = i; }
        if (cut > 16) over16++;
        if (cut > 30) over30++;
    }
    const length = layout.P * layout.P;
    const coordinates = riverFieldPageDirections([baked.keys[Math.floor(index / length)]], layout);
    const sample = (index % length) * 4;
    report.fieldExcavation = { maximumM: largest, texelsOver16M: over16, texelsOver30M: over30,
        pointEastSouthM: probe(coordinates.subarray(sample, sample + 3)).map(value => (value - half) * spacing) };
}
if (receiverGrade) {
    report.receiverGradeAdjustments = receiverChanges;
    report.receiverGradeWetTexelDelta = receiverWetDelta;
}
if (recoverThinBed) report.thinBedCorrections = thinBedCorrections;
report.surveyedOutlets = inspected.filter(river => river.surveyedOutlet).map(river => {
    const end = river.rec.points.subarray(river.rec.points.length - stride, river.rec.points.length - stride + 3);
    const water = sampleRiverField(baked.pages, layout, end);
    const bed = heightAt(end) + water.delta;
    return { rid: river.rid, stageM: river.destLevel, bakedStageM: water.found ? water.W : null,
        bedM: bed, wet: water.sdf > 0 && water.W > bed };
});
metadata[target] = report;
await writeFile(join(folder, 'metrics.json'), JSON.stringify(metadata, null, 2) + '\n');
if (auditGrade) {
    const stages = baked.prepared.map(({ S, fromPlane }) => {
        const path = Array.from(S.s, (_, i) => {
            const [x, y] = probe(fromPlane(S.x[i], S.y[i]));
            return [(y - half) * spacing, (x - half) * spacing];
        });
        return { rid: S.rid, path, stage: Array.from(S.W), s: Array.from(S.s) };
    });
    await writeFile(join(folder, target + '-stages.json'), JSON.stringify(stages) + '\n');
}
console.log(JSON.stringify(report));
