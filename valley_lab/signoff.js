const requested = new URLSearchParams(location.search).get('site');
const site = ['lakes', 'plateau', 'coast', 'lowland'].includes(requested) ? requested : 'alpine';
const path = file => `gallery/signoff/${site}/${file}`;
const gallery = document.querySelector('#gallery');
const format = (number, digits = 2) => number == null ? '—' : number.toFixed(digits);

async function showComparison() {
    document.querySelector(`[data-site="${site}"]`).setAttribute('aria-current', 'page');
    document.querySelector('#data').href = path('metrics.json');
    const response = await fetch(path('metrics.json'));
    if (!response.ok) throw new Error(`Comparison data unavailable (HTTP ${response.status})`);
    const data = await response.json();
    const simulated = data.series.proto;
    const measured = data.series[data.reference];
    document.querySelector('#site-title').textContent = data.site;
    const detail = data.heldOut ? ' The plateau was held out from calibration.' : '';
    document.querySelector('#context').textContent = `The candidate evolved for ${format(simulated.solve.years / 1e6, 1)} million years from SphereCraft’s unfiltered terrain.${detail} ${data.comparison}`;
    const figures = [['proto', 'SphereCraft · Eroded candidate'], [data.reference, measured.source.name]].map(([key, title]) => {
        const figure = document.createElement('figure');
        if (key !== 'proto') figure.className = 'earth';
        const caption = document.createElement('figcaption');
        caption.textContent = title;
        const link = document.createElement('a');
        const image = document.createElement('img');
        image.alt = title;
        link.append(image);
        figure.append(caption, link);
        gallery.append(figure);
        return { key, link, image };
    });
    const buttons = [...document.querySelectorAll('button[data-view]')];
    function setView(view) {
        gallery.dataset.view = view;
        for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
        for (const { key, link, image } of figures) {
            link.href = path(`${key}-${view}.jpg`);
            image.src = link.href;
        }
    }
    for (const button of buttons) button.addEventListener('click', () => setView(button.dataset.view));
    setView('detail');

    const metrics = [
        ['Incised density (km/km²)', s => format(s.incisedDensityKmPerKm2)],
        ['130–350 m relief (m)', s => format(s.reliefM[1], 1)],
        ['350–900 m relief (m)', s => format(s.reliefM[2], 1)],
        ['Off-channel roughness (m)', s => format(s.offChannelShortReliefM)],
        ['Gully spacing variation', s => s.gullySpacing?.transects ? `${format(s.gullySpacing.cvMedian)} (${s.gullySpacing.transects})` : '—'],
        ['Land gentler than 5°', s => `${format(s.gentleShare * 100, 1)}%`],
        ['Land steeper than 35°', s => `${format(s.wallShare * 100, 1)}%`],
        ['Land steeper than 45°', s => `${format(s.steepShare * 100, 1)}%`],
    ];
    const body = document.querySelector('tbody');
    for (const [label, value] of metrics) {
        const row = body.insertRow();
        const name = document.createElement('th');
        name.scope = 'row';
        name.textContent = label;
        row.append(name);
        for (const surface of [data.initial, simulated.stats, measured.stats]) row.insertCell().textContent = value(surface);
    }
    const { audit, timestep } = data;
    document.querySelector('#audit').textContent = `Mesh sampling moved the unfiltered start by ${format(audit.meshStartMAEM, 3)} m on average. On a shared mask outside channels, roughness changed from ${format(audit.offChannelInitialM)} to ${format(audit.offChannelFinalM)} m during erosion.`;
    document.querySelector('#timestep').textContent = `Halving both timesteps changed heights by ${format(timestep.heightMAEM)} m on average. Incised-channel F1 was ${format(timestep.exactF1)} per cell and ${format(timestep.nearF1)} within one 32 m cell. The half-step run had ${format(timestep.halfDensity)} km/km² of incised channels.`;
    if (simulated.lakeSpillCheck) {
        const message = document.querySelector('#lakes');
        message.hidden = false;
        const fill = check => format(check.maxRoutingFillAboveAuthoredLevelM, 3);
        message.textContent = `Maximum lake-bed movement was ${format(simulated.solve.fineWetHeightMaxDelta)} m. Maximum virtual fill above the authored lake level went from ${fill(simulated.initialLakeSpillCheck)} m at the start to ${fill(simulated.lakeSpillCheck)} m at the full step and ${fill(timestep.lakeSpillCheck)} m at the half step.`;
    }
    const source = document.createElement('a');
    source.href = data.earth.source;
    source.textContent = 'Copernicus DEM GLO-30 Public';
    document.querySelector('#credit').append(`${data.earth.credit} `, source);
}

showComparison().catch(error => { gallery.textContent = error.message; });
