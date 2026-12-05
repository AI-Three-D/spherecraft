const targets = {
    lakes: ['alpine-lake', 'Alpine lake valley · Steep rock above a gentle trough'],
    alpine: ['valley', 'Mountain valley · Connected floors between broken walls'],
    lowland: ['floodplain-meander', 'Floodplain meander · A wide floor with water in its low ground'],
    coast: ['scoured-lowland-river', 'Scoured lowland · A water edge shaped by the surrounding terrain'],
};
const requested = new URLSearchParams(location.search).get('site');
const site = Object.hasOwn(targets, requested) ? requested : 'lakes';
const path = file => 'gallery/floors/' + site + '/' + file;
const process = document.querySelector('#process');
const gallery = document.querySelector('#gallery');
const buttons = [...document.querySelectorAll('button[data-view]')];
const number = (value, digits = 2) => value == null ? '—' : value.toFixed(digits);
let view = 'ground';

function figure(title, url) {
    const block = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.textContent = title;
    const link = document.createElement('a');
    link.href = url;
    const image = document.createElement('img');
    image.src = url;
    image.alt = title;
    link.append(image);
    block.append(caption, link);
    return block;
}

async function show() {
    const dataUrl = path('metrics.json');
    const response = await fetch(dataUrl);
    if (!response.ok) throw new Error('Comparison data unavailable (HTTP ' + response.status + ')');
    const data = await response.json();
    document.querySelector('#site').textContent = data.site;
    document.querySelector('[data-site="' + site + '"]').setAttribute('aria-current', 'page');
    document.querySelector('#data').href = dataUrl;
    document.querySelector('[data-view="massif"]').hidden = !data.massifView;
    document.querySelector('#resolution').hidden = site !== 'lakes';
    document.querySelector('#measured').href = 'signoff.html?site=' + site;
    const [target, label] = targets[site];
    const targetLink = '../docs/reference/erosion-target-' + target + '.png';
    document.querySelector('#target figcaption').textContent = label;
    document.querySelector('#target a').href = targetLink;
    document.querySelector('#target img').src = targetLink;
    document.querySelector('#target img').alt = label;
    if (data.section) {
        document.querySelector('#section a').href = path(data.section);
        document.querySelector('#section img').src = path(data.section);
    }
    for (const [key, variant] of Object.entries(data.series)) {
        if (key !== 'proto') process.add(new Option(variant.title, key));
    }
    process.value = 'filled';
    const update = () => {
        const active = data.series[process.value];
        gallery.replaceChildren(
            figure(data.series.proto.title, path('proto-' + view + '.jpg')),
            figure(active.title, path(process.value + '-' + view + '.jpg')),
        );
        for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
        document.querySelector('#water').hidden = process.value !== 'water';
        document.querySelector('#section').hidden = !data.section || !['filled', 'water'].includes(process.value);
        const body = document.querySelector('tbody');
        const table = document.querySelector('.table');
        const status = document.querySelector('#run');
        const stats = active.fill;
        body.replaceChildren();
        table.hidden = !stats;
        status.textContent = '';
        if (!stats) return;
        const percent = value => value == null ? '—' : number(value * 100, 1) + '%';
        const rows = [
            ['Land gentler than 5°', 'landUnder5', percent],
            ['Land steeper than 35°', 'landOver35', percent],
            ['Connected flat ground (km²)', 'connectedFlatKm2', number],
            ['Floor edge within 64 m of a steep wall', 'floorEdgeWallShare64M', percent],
        ];
        for (const [name, key, format] of rows) {
            const row = body.insertRow();
            const title = document.createElement('th');
            title.scope = 'row';
            title.textContent = name;
            row.append(title);
            row.insertCell().textContent = format(stats.terrainBefore[key]);
            row.insertCell().textContent = format(stats.terrainAfter[key]);
        }
        status.textContent = 'The table compares this case before and after deposition. Sediment thicker than 2 m covers ' + number(stats.cropAreaWithOver2MDepositKm2) +
            ' km² of the rendered crop. Maximum deposition in the solve is ' + number(stats.maxDepositM, 1) + ' m.';
    };
    process.addEventListener('change', update);
    for (const button of buttons) button.addEventListener('click', () => {
        view = button.dataset.view;
        update();
    });
    update();
}

show().catch(error => { gallery.textContent = error.message; });
