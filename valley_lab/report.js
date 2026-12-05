import { KNOBS, METHODS, PRESETS } from './presets.js';

const el = id => document.getElementById(id);
const request = async path => {
    const response = await fetch(new URL(path, import.meta.url));
    if (!response.ok) throw new Error(`Review data unavailable at ${path}.`);
    return response.json();
};
const num = (x, d = 1) => x == null ? '—' : x.toFixed(d);
const units = (x, d, unit) => x == null ? '—' : `${num(x, d)} ${unit}`;
const ratio = x => x == null ? '—' : `${Math.round(100 * x)}%`;

function renderRows(id, data) {
    el(id).replaceChildren(...data.map(row => {
        const tr = document.createElement('tr');
        for (const [i, value] of row.entries()) {
            const td = document.createElement(i === 0 ? 'th' : 'td');
            if (!i) td.scope = 'row';
            td.textContent = value;
            tr.append(td);
        }
        return tr;
    }));
}

try {
    const [sites, gallery, soft, irregular, stats, gpu, uplift] = await Promise.all([
        request('./sites.json'), request('./gallery/pictures.json'), request('./gallery/soft/pictures.json'),
        request('./gallery/irregular/pictures.json'),
        request('./gallery/pilot.json'), request('./gallery/refinement.json'),
        request('./gallery/uplift.json'),
    ]);
    for (const site of sites) el('site').add(new Option(site.name, site.id));
    for (const [key, preset] of Object.entries(PRESETS)) el('preset').add(new Option(preset.name, key));
    el('preset').add(new Option('Soft profiles with fine RuneVision', 'soft'));
    el('preset').add(new Option('Irregular routing with soft profiles', 'irregular'));
    el('preset').add(new Option('Regional style map', 'map'));
    el('knob').add(new Option('None', ''));
    for (const knob of KNOBS) el('knob').add(new Option(knob.label, knob.key));
    const formatShape = m => [units(m.relief[1], 2, 'm'), units(m.relief[2], 2, 'm'), units(m.depth, 1, 'm'),
        ratio(m.lowerSideShare), units(m.ringing, 3, 'm')];
    const update = () => {
        const site = el('site').value, preset = el('preset').value, knob = el('knob').value;
        let directory = './gallery/', pictures;
        if (knob) pictures = gallery.pictures.filter(p => p.file.startsWith(`sweep-${knob}-`));
        else if (preset === 'map') pictures = gallery.pictures.filter(p => p.file === `${site}-styles.jpg`);
        else if (preset === 'soft' || preset === 'irregular') {
            pictures = (preset === 'soft' ? soft : irregular).pictures.filter(p => p.file.startsWith(`${site}-soft-`));
            directory = `./gallery/${preset}/`;
        } else pictures = gallery.pictures.filter(p => p.file.startsWith(`${site}-${preset}-`));
        el('pictures').replaceChildren(...pictures.map(({ file, label }) => {
            const figure = document.createElement('figure'), link = document.createElement('a');
            const img = document.createElement('img'), caption = document.createElement('figcaption');
            img.loading = 'lazy';
            img.src = directory + file;
            img.alt = label;
            link.href = img.src;
            link.append(img);
            caption.textContent = label;
            figure.append(link, caption);
            return figure;
        }));
        const region = stats.sites[site];
        renderRows('methods', Object.entries(region.results).map(([id, row]) => [
            METHODS[id], ...formatShape(row.metrics), units(row.convergence?.mean, 2, 'm'),
            units(row.seam?.gpuMs, 2, 'ms'), units(row.seam?.max, 4, 'm'),
        ]));
        renderRows('alternatives', Object.entries(region.alternatives).map(([name, row]) => [
            name, ...formatShape(row.metrics), units(row.tile?.gpuMs, 2, 'ms'),
        ]));
        const g = gpu.sites[site].projection;
        el('projection').textContent = `The resident reach index projected a ${g.side}² tile in ${units(g.dispatchMs, 2, 'ms')} of GPU time. The following four-step filter took ${units(g.filterMs, 2, 'ms')}. The full lab call took ${units(g.combinedWallMs, 1, 'ms')} with upload, fences and height readback. Independently projected tiles agreed at ${g.overlap.shared.toLocaleString()} shared samples, with a maximum difference of ${units(g.overlap.max, 5, 'm')}.`;
        el('status').textContent = knob === 'uplift'
            ? `The alpine site is outside the mapped convergence belts. A separate active belt rose ${units(uplift.meanLift, 0, 'm')} on average between the low and high settings.`
            : knob ? 'Knob sweeps use the alpine site.' : '';
    };
    for (const name of ['site', 'preset', 'knob']) el(name).addEventListener('change', update);
    update();
} catch (error) {
    el('status').textContent = error.message;
    console.error(error);
}
