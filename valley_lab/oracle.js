const selected = new URLSearchParams(location.search).get('site');
const site = ['lakes', 'coast', 'lowland'].includes(selected) ? selected : 'alpine';
const address = key => `gallery/oracle/${site === 'alpine' ? '' : `${site}/`}${key}`;
const labels = new Map([
    ['proto', 'SphereCraft · Unfiltered'],
    ['runevision', 'SphereCraft · RuneVision'],
    ['archived-profile', 'Earlier lab · Route profiles'],
    ['fastscape-concentrated', 'Fastscape · Concentrated flow'],
    ['fastscape-irregular', 'Fastscape · Irregular mesh'],
    ['heterogeneous-rock', 'Fastscape · Layered and fractured rock'],
    ['moderate-rock', 'Fastscape · Lower rock contrast'],
    ['threshold-failure', 'Fastscape · Threshold incision and slope failure'],
    ['storms-only', 'Fastscape · Variable runoff'],
    ['weathered', 'Fastscape · Geology, storms and slope failure'],
    ['relief-uplift', 'Fastscape · Uplift above local base level'],
    ['space', 'Landlab · SPACE'],
    ['earth', 'Measured · Swiss Alps'],
    ['earth-verdon', 'Measured · Verdon Gorge'],
    ['earth-badlands', 'Measured · South Dakota badlands'],
    ['earth-canyonlands', 'Measured · Canyonlands'],
    ['fastscape', 'Fastscape · Baseline'],
    ['fastscape-strong-dispersed', 'Fastscape · Strong incision, dispersed flow'],
    ['fastscape-weak-concentrated', 'Fastscape · Baseline incision, concentrated flow'],
    ['fastscape-growth', 'Fastscape · Mountain growth'],
    ['fastscape-textured', 'Fastscape · Starter texture and uplift'],
    ['fastscape-half', 'Fastscape · Half timestep'],
    ['fastscape-wide', 'Fastscape · Wider domain'],
    ['fastscape-concentrated-half', 'Concentrated flow · Half timestep'],
    ['fastscape-irregular-half', 'Irregular mesh · Half timestep'],
    ['fastscape-irregular-wide', 'Irregular mesh · Wider domain'],
    ['space-half', 'Landlab · SPACE half timestep'],
]);
const mainSurfaces = new Set(['proto', 'runevision', 'archived-profile', 'space', 'fastscape-irregular',
    'weathered', 'relief-uplift', 'heterogeneous-rock', 'moderate-rock', 'threshold-failure', 'storms-only', 'earth', 'earth-verdon',
    'earth-canyonlands', 'earth-badlands']);
const gallery = document.querySelector('#gallery');

async function loadGallery() {
    document.querySelector('#run-data').href = address('metrics.json');
    const response = await fetch(address('metrics.json'));
    if (!response.ok) throw new Error(`Run data unavailable (HTTP ${response.status})`);
    const data = await response.json();
    const { series, earth } = data;
    const entries = [...labels].filter(([key]) => Object.hasOwn(series, key));
    if (site !== 'alpine') {
        document.querySelector('#introduction').textContent = `${data.site} after 1.6 million simulated years, alongside unfiltered terrain and RuneVision.`;
    }
    const lakeKey = ['relief-uplift', 'weathered', 'fastscape-irregular', 'space'].find(key => series[key]?.lakeSpillCheck);
    const lakeRun = series[lakeKey];
    if (lakeRun?.lakeSpillCheck) {
        const { solve, lakeSpillCheck } = lakeRun;
        const validation = document.querySelector('#lake-validation');
        validation.hidden = false;
        validation.textContent = `${labels.get(lakeKey)} scored ${solve.fineLakeCells.toLocaleString()} sampled lake-bed elevations at 16 m. The footprint changed at ${solve.fineLakeFootprintChanges} samples and maximum bed movement was ${solve.fineWetHeightMaxDelta.toFixed(2)} m. The routing check needs more than 0.5 m of virtual fill for ${lakeSpillCheck.lakesNeedingOverHalfMetreOfRoutingFill} of ${lakeSpillCheck.sampledLakes} lakes.`;
    }
    if (site === 'lowland' && series.space?.soil) {
        const { areaShareOverTwoM, p95M } = series.space.soil;
        const validation = document.querySelector('#sediment-validation');
        validation.hidden = false;
        validation.textContent = `SPACE formed more than 2 m of sediment cover on ${(100 * areaShareOverTwoM).toFixed(1)}% of the measured crop. The 95th-percentile thickness was ${p95M.toFixed(1)} m.`;
    }
    const figures = entries.map(([key, label]) => {
        const fig = document.createElement('figure');
        if (series[key].source) fig.className = 'earth';
        const caption = document.createElement('figcaption');
        caption.textContent = label;
        const link = document.createElement('a');
        const img = document.createElement('img');
        img.alt = label;
        link.append(img);
        fig.append(caption, link);
        gallery.append(fig);
        return { key, fig, link, img };
    });
    const controls = [...document.querySelectorAll('[data-view]')];
    const showCalibration = document.querySelector('#show-calibration');
    showCalibration.closest('p').hidden = entries.every(([key]) => mainSurfaces.has(key));
    let activeView = 'overhead';
    function show(view) {
        activeView = view;
        for (const button of controls) button.setAttribute('aria-pressed', String(button.dataset.view === view));
        for (const { key, fig, link, img } of figures) {
            fig.hidden = !showCalibration.checked && !mainSurfaces.has(key);
            if (fig.hidden) continue;
            link.href = address(`${key}-${view}.jpg`);
            img.src = link.href;
        }
    }
    for (const button of controls) button.addEventListener('click', () => show(button.dataset.view));
    showCalibration.addEventListener('change', () => show(activeView));
    show(activeView);

    const body = document.querySelector('tbody');
    for (const [key, label] of entries) {
        const { reliefM, incisedDensityKmPerKm2, slopeMedianDegrees, steepShare, nearGridDirectionShare,
            offChannelShortReliefM, gullySpacing } = series[key].stats;
        const row = body.insertRow();
        const name = document.createElement('th');
        name.scope = 'row';
        name.textContent = label;
        row.append(name);
        const spacingTitle = gullySpacing?.transects ? `${gullySpacing.transects} transects with at least four gully crossings` : 'Insufficient crossings';
        for (const value of [reliefM[1].toFixed(1), reliefM[2].toFixed(1), offChannelShortReliefM?.toFixed(2) ?? '—', incisedDensityKmPerKm2.toFixed(2),
            gullySpacing?.medianM ? Math.round(gullySpacing.medianM) : '—',
            gullySpacing?.transects ? `${gullySpacing.cvMedian.toFixed(2)} (${gullySpacing.transects})` : '—',
            `${slopeMedianDegrees.toFixed(1)}°`, `${(steepShare * 100).toFixed(1)}%`,
            nearGridDirectionShare == null ? '—' : `${(nearGridDirectionShare * 100).toFixed(0)}%`]) row.insertCell().textContent = value;
        row.cells[5].title = spacingTitle;
        row.cells[6].title = spacingTitle;
    }
    const checks = [['fastscapeTimestep', 'Baseline timestep halving'], ['fastscapeDomain', 'Wider parent domain'],
        ['concentratedTimestep', 'Concentrated-flow timestep halving'], ['irregularTimestep', 'Irregular-mesh timestep halving'],
        ['irregularDomain', 'Irregular mesh with wider parent'], ['spaceTimestep', 'SPACE timestep halving']];
    for (const [key, label] of checks) {
        if (!data[key]) continue;
        const { heightMAEM, incisedF1AtExactly32MGrid, incisedF1WithinOneCell } = data[key];
        const result = document.createElement('li');
        result.textContent = `${label} changed heights by ${heightMAEM.toFixed(2)} m on average. Incised drainage F1 was ${incisedF1AtExactly32MGrid?.toFixed(2) ?? 'unavailable'} per cell and ${incisedF1WithinOneCell?.toFixed(2) ?? 'unavailable'} within one cell.`;
        document.querySelector('#sensitivity').append(result);
    }
    document.querySelector('#attribution').hidden = !earth;
    document.querySelector('#measured-camera').hidden = !earth;
    if (earth) {
        const source = document.createElement('a');
        source.href = earth.source;
        source.textContent = 'Copernicus DEM GLO-30 Public';
        document.querySelector('#dem-credit').append(`${earth.credit} `, source);
    }
}

loadGallery().catch(error => { gallery.textContent = error.message; });
