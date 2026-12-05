const site = new URLSearchParams(location.search).get('site') === 'lowland' ? 'lowland' : 'lakes';
const base = 'gallery/trunks/' + site + '/';
const gallery = document.querySelector('#gallery');
const buttons = [...document.querySelectorAll('button[data-view]')];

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

async function setup() {
    const url = base + 'metrics.json';
    const response = await fetch(url);
    if (!response.ok) throw new Error('Comparison data unavailable (HTTP ' + response.status + ')');
    const report = await response.json();
    const measures = report.measures;
    document.querySelector('#site').textContent = report.site + ' · Routed floor';
    document.querySelector('[data-site="' + site + '"]').setAttribute('aria-current', 'page');
    document.querySelector('#data').href = url;
    document.querySelector('#profile-check').hidden = site !== 'lakes';
    const width = measures.floorWidthMRange.map(Math.round).join('–');
    const gentle = measures.gentleDryFloorKm2.map(area => area.toFixed(2)).join(' → ');
    document.querySelector('#measure').textContent =
        (measures.trunkLengthM / 1000).toFixed(2) + ' km routed trunk · ' + width +
        ' m design width · ' + gentle + ' km² of gentle dry ground inside the floor.';
    const concept = site === 'lowland' ? 'floodplain-meander' : 'valley';
    const target = '../docs/reference/erosion-target-' + concept + '.png';
    function select(view) {
        const imageView = view === 'floor' ? 'ground' : view;
        const variant = view === 'floor' ? 'floor' : 'water';
        gallery.replaceChildren(
            panel('Prior terrain', base + 'proto-' + imageView + '.jpg'),
            panel('Constructed reach', base + variant + '-' + imageView + '.jpg'),
            panel('Owner concept', target),
        );
        for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
    }
    for (const button of buttons) button.addEventListener('click', () => select(button.dataset.view));
    select('ground');
}

setup().catch(error => { gallery.textContent = error.message; });
