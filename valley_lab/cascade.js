const sites = {
    lakes: { styles: ['bedrock', 'alluvial', 'fans', 'migration'], target: 'floodplain-meander', earth: 'earth-annecy', name: 'Annecy DEM' },
    coast: { styles: ['fjords', 'ice', 'hanging'], target: 'alpine-lake', earth: 'earth-geiranger', name: 'Geirangerfjord DEM' },
    alpine: { styles: ['badlands', 'washes', 'scree'], target: 'valley', earth: 'earth-verdon', name: 'Verdon DEM' },
    plateau: { styles: ['gorges', 'benches', 'washes'], target: 'scoured-lowland-river', earth: 'earth-canyonlands', name: 'Canyonlands DEM' },
    lowland: { styles: ['outwash', 'scoured', 'drumlins'], target: 'green-valley-river', earth: 'earth-powder', name: 'Powder River DEM' },
};
const request = new URLSearchParams(location.search).get('site');
const site = Object.hasOwn(sites, request) ? request : 'lakes';
const config = sites[site];
const root = `gallery/cascade/${site}/`;
const gallery = document.querySelector('#gallery');
const variant = document.querySelector('#variant');
const view = document.querySelector('#view');

function panel(title, path) {
    const figure = document.createElement('figure');
    const label = document.createElement('figcaption');
    label.textContent = title;
    const link = document.createElement('a');
    link.href = path;
    const img = document.createElement('img');
    img.src = path;
    img.alt = title;
    link.append(img);
    figure.append(label, link);
    return figure;
}

async function load() {
    const response = await fetch(root + 'metrics.json');
    if (!response.ok) throw new Error('The comparison data is unavailable.');
    const report = await response.json();
    document.querySelector('#site').textContent = report.site;
    document.querySelector('#measurements').href = root + 'metrics.json';
    document.querySelector('#climate').textContent =
        report.climate.temperatureC.toFixed(1) + ' °C · humidity ' + report.climate.humidity.toFixed(2);
    for (const key of [...config.styles, 'proto']) {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = report.series[key].title;
        variant.append(option);
    }
    function show() {
        const suffix = '-' + view.value + '.jpg';
        const earthSuffix = view.value === 'overview' ? '-overhead.jpg' : suffix;
        const earthRoot = site === 'coast' ? root : `gallery/signoff/${site}/`;
        gallery.replaceChildren(
            panel('Prior teacher', root + 'archive' + suffix),
            panel(report.series[variant.value].title, root + variant.value + suffix),
            panel(config.name, earthRoot + config.earth + earthSuffix),
            panel('Owner concept', '../docs/reference/erosion-target-' + config.target + '.png'),
        );
    }
    const table = document.querySelector('#routes');
    for (const [method, label] of [['point', 'Point inflow'], ['edge', 'Boundary flux'], ['corridor', 'Resolved corridor']]) {
        const stat = report.experiments[method];
        const row = document.createElement('tr');
        for (const text of [label, stat.percentWithin2Km.toFixed(0) + '%',
            Math.round(stat.meanTrunkOffsetM) + ' m', Math.round(stat.outletOffsetM) + ' m']) {
            const cell = document.createElement('td');
            cell.textContent = text;
            row.append(cell);
        }
        table.append(row);
    }
    variant.addEventListener('change', show);
    view.addEventListener('change', show);
    show();
}

load().catch(error => { gallery.textContent = error.message; });
