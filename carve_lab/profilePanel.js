// Live performance panel: frame pacing, GPU time by category (draw, lab
// compute, terrain generation), generation throughput and latency, the
// costliest passes, and benchmark results.

const WINDOW = 240;
const GRAPH_MAX_MS = 33.3;

export class ProfilePanel {
    constructor(root, { profiler, streamer }) {
        this.profiler = profiler;
        this.streamer = streamer;
        this.intervals = [];
        this.cpu = [];
        this.draw = [];
        this.generation = [];
        this._lastText = 0;
        root.innerHTML = `
            <div class="perf-head"><span class="perf-ms"></span></div>
            <div class="perf-busy"></div>
            <canvas class="perf-graph" width="560" height="120"></canvas>
            <div class="perf-legend"><i class="cpu"></i>frame interval <i class="gpu"></i>draw GPU <i class="gen"></i>generation GPU <span>8.3 / 16.7 / 33.3 ms</span></div>
            <div class="perf-gen"></div>
            <table class="perf-passes"></table>
            <div class="perf-note"></div>
            <div class="perf-actions">
                <button type="button" data-action="reset">Reset stats</button>
                <button type="button" data-action="bench">Bench generation</button>
                <button type="button" data-action="benchHole">Bench hole index</button>
                <button type="button" data-action="benchInsert">Bench insert</button>
                <button type="button" data-action="copy">Copy last result</button>
            </div>
            <div class="perf-bench"></div>`;
        this.msEl = root.querySelector('.perf-ms');
        this.busyEl = root.querySelector('.perf-busy');
        this.graph = root.querySelector('.perf-graph');
        this.ctx = this.graph.getContext('2d');
        this.genEl = root.querySelector('.perf-gen');
        this.passesEl = root.querySelector('.perf-passes');
        this.noteEl = root.querySelector('.perf-note');
        this.benchEl = root.querySelector('.perf-bench');
        this.buttons = Object.fromEntries([...root.querySelectorAll('button[data-action]')].map(b => [b.dataset.action, b]));
        this._lastGenAt = performance.now();
    }

    /** Once per frame with the frame interval and this frame's CPU time. */
    frame(intervalMs, cpuMs) {
        push(this.intervals, intervalMs);
        push(this.cpu, cpuMs);
        // GPU work read back since the last frame, by category.
        const now = performance.now();
        let draw = 0, gen = 0;
        for (let i = this.profiler.samples.length - 1; i >= 0; i--) {
            const s = this.profiler.samples[i];
            if (s.at <= this._lastGenAt) break;
            if (s.category === 'draw') draw += s.ms;
            else if (s.category === 'generation') gen += s.ms;
        }
        this._lastGenAt = now;
        push(this.draw, draw || NaN);
        push(this.generation, gen);
        this._drawGraph();
        if (now - this._lastText > 300) {
            this._lastText = now;
            this._drawText();
        }
    }

    _drawText() {
        const n = this.intervals.length;
        if (!n) return;
        const avg = mean(this.intervals);
        const sorted = [...this.intervals].sort((a, b) => a - b);
        const p99 = sorted[Math.min(n - 1, Math.floor(n * 0.99))];
        const rates = this.profiler.rates(1000);
        const stats = this.profiler.supported ? this.profiler.stats() : [];
        const drawAvg = stats.filter(s => s.category === 'draw').reduce((a, s) => a + s.avgMs, 0);
        this.msEl.textContent = `${(1000 / avg).toFixed(0)} fps · ${avg.toFixed(1)} ms avg · ${p99.toFixed(1)} ms p99`;
        this.busyEl.textContent = `CPU ${fmt(mean(this.cpu))} ms/frame · draw GPU ${fmt(drawAvg)} ms/frame · `
            + `generation GPU ${fmt(rates.generation ?? 0)} ms/s · lab compute ${fmt(rates.lab ?? 0, 2)} ms/s`;
        const g = this.streamer.summary();
        const ms = (s) => s ? `${s.avg.toFixed(1)} / ${s.p95.toFixed(1)}` : '–';
        this.genEl.innerHTML = `<b>Generation</b> ${g.tilesPerSecond.toFixed(1)} tiles/s · queued ${g.queued} · in flight ${g.inFlight} · `
            + `done ${g.generated}${g.failed ? ` · failed ${g.failed}` : ''}<br>`
            + `ms avg / p95 — request→ready ${ms(g.total)} · queue wait ${ms(g.wait)} · encode ${ms(g.encode)} · GPU+copy ${ms(g.gpu)}`;
        if (!this.profiler.supported) {
            this.noteEl.textContent = 'GPU timings unavailable: the adapter lacks timestamp-query.';
            return;
        }
        this.noteEl.textContent = this.profiler.quantized
            ? 'Timestamps look quantized to 0.1 ms. For exact pass times enable chrome://flags/#enable-webgpu-developer-features.'
            : '';
        const top = stats.slice(0, 12);
        const scale = Math.max(...top.map(s => s.msPerSecond), 0.001);
        this.passesEl.innerHTML = '<tr><th>pass (last 5 s)</th><th>n</th><th>avg ms</th><th>p95</th><th>ms/s</th><th></th></tr>'
            + top.map(s => `<tr class="cat-${s.category}"><td title="${esc(s.name)}">${esc(s.name)}</td><td>${s.count}</td><td>${s.avgMs.toFixed(3)}</td>`
                + `<td>${s.p95Ms.toFixed(3)}</td><td>${s.msPerSecond.toFixed(2)}</td>`
                + `<td class="bar"><span style="width:${(s.msPerSecond / scale * 100).toFixed(1)}%"></span></td></tr>`).join('');
    }

    _drawGraph() {
        const { ctx, graph } = this;
        const w = graph.width, h = graph.height;
        ctx.clearRect(0, 0, w, h);
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 1;
        for (const ms of [1000 / 120, 1000 / 60, 1000 / 30]) {
            const y = h - ms / GRAPH_MAX_MS * h;
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
        }
        const line = (values, color) => {
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.beginPath();
            let started = false;
            values.forEach((v, i) => {
                if (!Number.isFinite(v)) return;
                const x = (i + WINDOW - values.length) / (WINDOW - 1) * w;
                const y = h - Math.min(v, GRAPH_MAX_MS) / GRAPH_MAX_MS * h;
                if (started) ctx.lineTo(x, y); else ctx.moveTo(x, y);
                started = true;
            });
            ctx.stroke();
        };
        line(this.intervals, '#7fb8ff');
        line(this.draw, '#ffb35c');
        line(this.generation, '#8fe388');
    }

    showGenerationBench(result) {
        const rows = result.byDepth.map(r => `<tr><td>${r.depth}</td><td>${r.tileMeters.toFixed(0)}</td><td>${r.count}</td>`
            + `<td>${f3(r.gpuMs.avg)}</td><td>${f3(r.gpuMs.p95)}</td><td>${f3(r.cpuMs.avg)}</td><td>${f3(r.latencyMs.avg)}</td></tr>`).join('');
        const passes = result.passesPerTile.slice(0, 10).map(p => `<tr><td colspan="3" title="${esc(p.name)}">${esc(p.name)}</td>`
            + `<td>${f3(p.avgMsPerTile)}</td><td colspan="3">${p.count} runs</td></tr>`).join('');
        this.benchEl.innerHTML = `<b>Generation benchmark</b> (${result.outputs.join(', ')}; ${result.tiles} tiles${result.quantized ? '; timestamps quantized' : ''})
            <table><tr><th>depth</th><th>tile m</th><th>n</th><th>GPU avg</th><th>p95</th><th>CPU</th><th>latency</th></tr>${rows}
            <tr><th colspan="3">pass</th><th>ms/tile</th><th colspan="3"></th></tr>${passes}</table>`;
    }

    showHoleBench(result) {
        this.benchEl.innerHTML = `<b>Hole index benchmark</b> ${result.builds} builds of ${result.tiles} tiles:
            ${f3(result.gpuMs.avg)} ms avg, ${f3(result.gpuMs.p95)} ms p95 per build (${f3(result.gpuMs.avg / Math.max(1, result.tiles))} ms per tile)`;
    }

    showInsertBench(result) {
        const rows = result.rows.map(r => `<tr><td>${r.depth}</td><td>${r.cellM}</td><td>${f3(r.coreMs)}</td><td>${f3(r.shellMs)}</td><td>${r.triangles.toLocaleString()}</td><td>${(r.bytes / 2 ** 20).toFixed(1)}</td></tr>`).join('');
        this.benchEl.innerHTML = `<b>Insert benchmark</b> (${esc(result.generator)}; ${result.builds} builds per depth)
            <table><tr><th>depth</th><th>cell m</th><th>cores GPU ms</th><th>shells</th><th>triangles</th><th>MiB</th></tr>${rows}</table>`;
    }

    showMessage(text) { this.benchEl.textContent = text; }
}

const f3 = (v) => Number.isFinite(v) ? v.toFixed(3) : '–';
const fmt = (v, digits = 1) => Number.isFinite(v) ? v.toFixed(digits) : '–';
const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function mean(values) { const f = values.filter(Number.isFinite); return f.length ? f.reduce((a, b) => a + b, 0) / f.length : NaN; }
function push(list, value) { list.push(value); if (list.length > WINDOW) list.shift(); }
