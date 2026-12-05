const sites = {
    lowland: ['floodplain-meander', 'Connected lowland network'],
    lakes: ['alpine-lake', 'Connected lake network'],
    'lakes-reference': ['alpine-lake', 'Lake network on the reference bake'],
    coast: ['scoured-lowland-river', 'Coastal network'],
    alpine: ['valley', 'Alpine trough'],
    'alpine-wide': ['green-valley-river', 'Alpine trough, wider domain'],
    edge: ['floodplain-meander', 'Lowland transition control'],
};
const requested = new URLSearchParams(location.search).get('site');
const site = Object.hasOwn(sites, requested) ? requested : 'lowland';
const [target, heading] = sites[site];
const gallery = document.querySelector('#gallery');
const buttons = [...document.querySelectorAll('button[data-view]')];
const folder = 'gallery/network/' + site + '/';

function panel(title, url) {
    const figure = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.textContent = title;
    const link = document.createElement('a');
    link.href = url;
    const image = document.createElement('img');
    image.src = url;
    image.alt = title;
    link.append(image);
    figure.append(caption, link);
    return figure;
}

function kilometres(metres) {
    return (metres / 1000).toFixed(1) + ' km';
}

function areaChange(areas) {
    return areas.map(area => area.toFixed(2)).join(' → ') + ' km² of gentle dry floor';
}

async function setup() {
    const response = await fetch(folder + 'metrics.json');
    if (!response.ok) throw new Error('Comparison data unavailable (HTTP ' + response.status + ')');
    const report = await response.json();
    const alpine = site.startsWith('alpine');
    const edge = site === 'edge';
    const network = !alpine && !edge;
    const m = alpine ? report.series.variable.measures : report.measures;

    document.querySelector('#site').textContent = heading;
    document.querySelector('[data-site="' + site + '"]').setAttribute('aria-current', 'page');
    document.querySelector('#data').href = folder + 'metrics.json';
    document.querySelector('[data-view="overview"]').hidden = !report.overviewWidth;
    document.querySelector('[data-view="floor"]').hidden = !network;
    const summary = [network ? kilometres(m.networkLengthM) + ' of routed channels' : kilometres(m.trunkLengthM),
        areaChange(network ? m.gentleDryFloorKm2In8KmView : m.gentleDryFloorKm2)];
    if (network) {
        for (const [counts, label] of [[m.wetJunctions, 'junctions'], [m.wetLakeInlets, 'lake inlets'],
            [m.wetLakeSpills, 'spillways'], [m.wetSeaMouths, 'sea mouths']]) {
            if (counts[1]) summary.push(counts.join('/') + ' wet ' + label);
        }
    }
    document.querySelector('#measure').textContent = summary.join(' · ');

    function select(view) {
        const imageView = view === 'floor' ? 'ground' : view;
        const original = edge ? 'gallery/trunks/lowland/floor-' : folder + 'proto-';
        const candidate = alpine ? 'variable' : edge || view === 'floor' ? 'floor' : 'water';
        gallery.replaceChildren(
            panel(edge ? 'Previous two transitions' : 'Prior terrain', original + imageView + '.jpg'),
            panel(alpine ? 'Rock and relief fitted to each wall' : edge ? 'Single transition' : 'Connected floors',
                folder + candidate + '-' + imageView + '.jpg'),
            alpine ? panel('Previous uniform apron', folder + 'aligned-' + imageView + '.jpg')
                : panel('Owner concept', '../docs/reference/erosion-target-' + target + '.png'),
        );
        if (alpine) gallery.append(panel('Owner concept', '../docs/reference/erosion-target-' + target + '.png'));
        for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
    }
    for (const button of buttons) button.addEventListener('click', () => select(button.dataset.view));
    select(edge ? 'detail' : 'ground');
}

setup().catch(error => { gallery.textContent = error.message; });
