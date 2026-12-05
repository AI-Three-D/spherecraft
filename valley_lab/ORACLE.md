# Phase 1a erosion reference pilot

[Open the reference gallery](http://localhost:8000/valley_lab/oracle.html) with `python3 server.py` running. Select an 8.2 km or 4.3 km hillshade or the game-material ground view. **Show calibration and sensitivity runs** adds the controls. The [run data](gallery/oracle/metrics.json) records each solver, settings, timing, memory, comparison statistics and DEM source.

The earlier route-profile candidate is rendered on this pilot's 16 m grid with the gorges settings and 20 km catchment preparation from its original gallery.

This pilot covers the alpine owner site. Its goal is to determine which processes and scales can serve as a reference before calibrating a runtime filter.

## What ran

- The 49.152 km parent uses a 64 m grid and supplies the 16.384 km nested domain at 16 m spacing. The parent and the nest evolve for 1.6 million years. The parent supplies its changing boundary elevations and runoff from every crossing. Each parcel of external runoff is counted at its first crossing only. The central 8.192 km has a 4.096 km buffer from the inner rim.
- The inputs use SphereCraft's sampled unfiltered terrain, lake cells, humidity, lithology and tectonic convergence. The base uplift rate scales by convergence. The alpine inner grid has zero convergence and no authored lake. The parent has 43 authored wet samples, preserved to the stored precision.
- **Fastscape** uses priority-flood routing, multiple downhill receivers and implicit stream-power incision. The raster control uses Fastscape's implicit linear hillslope diffusion. Parameter trials progressively concentrate flow, strengthen bedrock incision, reduce creep, and vary the starting terrain. The starter-texture control reuses at most 0.8 m of fine authored terrain. The mountain-growth control builds 78% of the relief above the broad massif threshold during the simulation. Both are historical forcing experiments.
- **Irregular Fastscape** keeps the strong raster run's parent and incision settings. It evolves a perturbed Delaunay mesh and uses a finite-element hillslope flux with stability-based substepping. Vertex perturbations move sample positions within their grid cells. The mesh uses resampled authored heights. At lakes and the coast it keeps wet nodes and their immediate shores at the original sample positions. It projects to the common raster once for measurement and rendering.
- **SPACE** uses Landlab's bedrock erosion, alluvial entrainment/deposition and nonlinear Taylor hillslope transport. Its routing is single receiver. Replacing only Landlab's native priority-flood D8 implementation with Fastscape's compiled D8 agreed on 99.9993% of receiver nodes in the initial field. The one-step height MAE was under 0.000001 m. Receiver distances, order and aggregate runoff were checked. Landlab's native option remains available. The coarse parent supplies water and elevation. It uses detachment-limited physics, so coarse sediment inflow is absent. Authored open water remains fixed, with any simulated sediment there removed and counted separately.
- **Measured terrain** is Copernicus DEM GLO-30 Public, reprojected onto a 32 m UTM grid. Lauterbrunnen shows Alpine relief including glacial landforms. Verdon shows a confined, branching fluvial gorge. Terrain values in the measured references describe the surface, including vegetation and structures. The ground views use synthetic climate for the game's production material. The quantitative comparison uses the same 32 m grid pitch and physical crop for all surfaces. [Copernicus GLO-30 Public dataset](https://registry.opendata.aws/copernicus-dem/)

## Interpretation

The density metric reroutes each height field independently. It reports tributaries covering 0.05–5 km² of upstream area and at least 1% downhill grade. The incised subset additionally has terrain at least 3 m higher on both sides, 64 m from the center. A long, deep trunk cannot dominate this metric. The relief columns report the spatial RMS of height differences between shared Gaussian scales. Different mature landscapes can legitimately have very different values, as the two measured sites show.

The weak multiple-flow run is numerically steady and leaves gently curving but smooth hills. Stronger concentration and incision make side gullies across the slopes, with visible grid-aligned reaches. SPACE builds substantial alluvial cover in hollows but softens whole-slope relief on this calibration. The measured terrain has nested, branching relief at several scales. The alpine pilot alone does not establish alluvial fans, dated terraces, mature meanders, narrow bed geometry or glacial processes as reference targets.

| Surface | 130–350 m relief | 350–900 m relief | Incised density | Near grid bearing |
| --- | ---: | ---: | ---: | ---: |
| Unfiltered | 7.7 m | 34.4 m | 0.07 km/km² | 55% |
| RuneVision | 14.7 m | 43.8 m | 0.53 km/km² | 39% |
| Earlier route profiles | 9.2 m | 36.2 m | 0.57 km/km² | 45% |
| Fastscape, strong incision and dispersed flow | 13.2 m | 38.4 m | 1.55 km/km² | 30% |
| Fastscape, concentrated raster | 11.0 m | 36.7 m | 1.28 km/km² | 44% |
| Fastscape, irregular mesh | 10.6 m | 35.9 m | 1.26 km/km² | 30% |
| Landlab SPACE | 6.4 m | 29.3 m | 0.50 km/km² | 61% |
| Measured Swiss Alps | 16.8 m | 47.4 m | 0.95 km/km² | 27% |
| Measured Verdon Gorge | 13.4 m | 31.5 m | 0.89 km/km² | 26% |

At the same concentrated-flow settings, the irregular mesh cut the share of tributary bearings within 5° of the raster axes or diagonals from 44% to 30%, while keeping incised density near 1.3 km/km². It took 286 s and used 3.31 GiB peak RSS. The 66 km parent left the scored crop within 0.01 mm and preserved every scored tributary pixel. Halving the parent and inner timesteps changed heights by 1.83 m MAE and scored incised-channel F1 of 0.78 exactly and 0.91 within one cell. The relief gap and timestep sensitivity keep this a pilot. Phase 1a remains open for visual review before expanding the reference set.

The parameter controls show that high flow concentration alone is insufficient. It reduced 130–350 m relief from 7.7 m on the unfiltered surface to 5.9 m with baseline incision and creep. Stronger incision and lower creep at the original flow exponent raised that relief to 13.2 m, increased incised density to 1.55 km/km² and had the same 30% grid-bearing share as the irregular solve. Its hillshade shows broader, smoother gullies and a more angular main valley.

The 4,000-year SPACE run has more than 2 m of alluvium on 18.8% of the crop and a 95th-percentile thickness of 29.9 m. It took 242 s and used 2.12 GiB peak resident memory. The 2,000-year run took 433 s. Halving the timestep changed the terrain by 3.05 m MAE and yielded incised-channel F1 of 0.77 at exact pixels and 0.95 within one 32 m cell. The control with alluvium therefore needs finer timesteps and better terrain calibration before it can serve as a reference.

Fastscape's baseline took 115 s and used 1.40 GiB peak resident memory. Halving both parent and fine timesteps changed the center by 0.36 m on average, with incised tributary F1 of 0.96 at exact pixels. Expanding the parent from 49 to 66 km preserved the 8.2 km crop at float32 precision, despite increasing the wet sample count from 43 to 183. This boundary result applies to the baseline at this site. The stronger raster run took 126 s, with a half-step difference of 0.86 m and exact/one-cell tributary F1 of 0.86/0.97.

The [Fastscape stream-power API](https://fastscapelib.readthedocs.io/en/latest/api_python/_api_generated/fastscapelib.SPLEroder.html) and [Landlab SPACE example](https://landlab.readthedocs.io/en/latest/tutorials/landscape_evolution/space/SPACE_large_scale_eroder_user_guide_and_examples.html) document the numerical components. The published [Fortran FastScape model](https://fastscape.org/fastscapelib-fortran/) offers a separate multiple-flow model with sediment transport for a future cross-check.

## Authored lake check

[Lake-district comparison](http://localhost:8000/valley_lab/oracle.html?site=lakes) used the same irregular model, settings, duration and grid sizes. The inner grid contains eight sampled lake records and 8,688 wet samples. The parent has 14,027 wet samples. All those elevations and lake footprints were preserved. An independent priority-flood calculation at 16 m found all eight lakes required over 0.5 m of virtual routing fill on the unfiltered terrain, with a maximum of 3.09 m. After the land evolved, the maximum was 0.02 m and all eight were below 0.5 m. This measures how high water would need to rise above the authored level to leave its basin on the sampled terrain. A river-system review still needs to check the resulting outlets, terminal lakes and downstream courses.

Run time was 342 s and peak RSS was 2.51 GiB. The lake-district massif has overly regular radial gullies in the ground view. Whole-area relief and grid bearings alone cannot detect that kind of repetition.

## Reproduce

Tested on Apple Silicon with Python 3.11. Install into a temporary environment. Keep the GeoTIFFs, 16 m grids and solve arrays outside the repository. Run the game server in a separate terminal.

```sh
uv venv --python 3.11 /private/tmp/spherecraft-oracle-env
uv pip install --python /private/tmp/spherecraft-oracle-env/bin/python -r tools/valley-lab/oracle/requirements.txt
node tools/valley-lab/collect.mjs /private/tmp/spherecraft-oracle-coarse alpine 769 64
node tools/valley-lab/collect.mjs /private/tmp/spherecraft-oracle-fine alpine 1025 16
node tools/valley-lab/collect.mjs /private/tmp/spherecraft-oracle-wide alpine 1025 64
```

Download the [Lauterbrunnen tile](https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/Copernicus_DSM_COG_10_N46_00_E007_00_DEM/Copernicus_DSM_COG_10_N46_00_E007_00_DEM.tif) and [Verdon tile](https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/Copernicus_DSM_COG_10_N43_00_E006_00_DEM/Copernicus_DSM_COG_10_N43_00_E006_00_DEM.tif). Record their local paths as `ORACLE_ALPS_TIF` and `ORACLE_VERDON_TIF`.

```sh
export MPLCONFIGDIR=/private/tmp/spherecraft-oracle-mpl
oracle_python=/private/tmp/spherecraft-oracle-env/bin/python
oracle_coarse=/private/tmp/spherecraft-oracle-coarse/alpine.f32
oracle_fine=/private/tmp/spherecraft-oracle-fine/alpine.f32
oracle_runs=/private/tmp/spherecraft-oracle-output
oracle_run() {
    "$oracle_python" -B tools/valley-lab/oracle/run.py "$oracle_coarse" "$oracle_fine" "$@"
}
oracle_run "$oracle_runs/fastscape.npz"
oracle_run "$oracle_runs/fastscape-half.npz" --dt 4000
oracle_run "$oracle_runs/fastscape-concentrated.npz" --k 0.0000017 --diffusivity .003 --slope-exponent 12
oracle_run "$oracle_runs/fastscape-concentrated-half.npz" --k 0.0000017 --diffusivity .003 --slope-exponent 12 --dt 4000
oracle_run "$oracle_runs/fastscape-strong-dispersed.npz" --k 0.0000017 --diffusivity .003
oracle_run "$oracle_runs/fastscape-weak-concentrated.npz" --slope-exponent 12
oracle_run "$oracle_runs/fastscape-textured.npz" --k 0.0000017 --diffusivity .003 --slope-exponent 12 --inherited-texture .8 --paleouplift .0002
oracle_run "$oracle_runs/fastscape-growth.npz" --k .0000032 --diffusivity .006 --slope-exponent 9 --inherited-texture .8 --massif-growth .78
oracle_run "$oracle_runs/fastscape-irregular.npz" --model irregular --k 0.0000017 --diffusivity .003 --slope-exponent 12
oracle_run "$oracle_runs/fastscape-irregular-half.npz" --model irregular --k 0.0000017 --diffusivity .003 --slope-exponent 12 --dt 4000
oracle_coarse=/private/tmp/spherecraft-oracle-wide/alpine.f32 oracle_run "$oracle_runs/fastscape-irregular-wide.npz" --model irregular --k 0.0000017 --diffusivity .003 --slope-exponent 12
oracle_run "$oracle_runs/space.npz" --model space --dt 4000
oracle_run "$oracle_runs/space-half.npz" --model space --dt 2000
oracle_coarse=/private/tmp/spherecraft-oracle-wide/alpine.f32 oracle_run "$oracle_runs/fastscape-wide.npz"
node tools/valley-lab/oracle/profile.mjs "$oracle_runs/archived-profile.f32"
"$oracle_python" -B tools/valley-lab/oracle/compare.py "$oracle_fine" "$ORACLE_ALPS_TIF" "$oracle_runs" \
    /private/tmp/spherecraft-oracle-render --verdon "$ORACLE_VERDON_TIF"
node tools/valley-lab/oracle/render.mjs /private/tmp/spherecraft-oracle-render valley_lab/gallery/oracle
```

For the lake-district check, sample `lakes` with the same 769×64 m parent and 1025×16 m inner grids. Run the irregular-mesh command with those samples and a separate output directory. `compare.py` takes `-` in place of the DEM for a game-only comparison. Render that comparison to `valley_lab/gallery/oracle/lakes`.

## Weathering, storms and slope failure

The new comparisons keep the 1.6 Myr duration and the 49 km parent with its 16 m inner grid. The alpine and lake-district runs reuse the original samples. The coast and continental lowland use the same grid sizes and a separate catchment. The shared 32 m measurements now include RMS short-scale relief outside a 64 m buffer at incised channels and water. The gully-spacing calculation follows the contour of the 145 m-smoothed surface on slopes above 0.18 grade, sampling every 32 m along 1.47 km transects. The reported coefficient of variation is the median across transects with at least four intersections. The hover text and JSON give the sample count. A metric based on sparse crossings has limited support.

- **Layered and fractured rock.** Erodibility keeps the game's lithology and adds broad weathering provinces, elongated fractured zones, and hard outcrops at several spatial scales. The buried column uses unequal layers 8–66 m thick and a displaced stratigraphic block. Incision samples the layer exposed at each step, with the column moving with uplift. The layer exposure changes erosion without adding bands directly to the final heights.
- **Variable runoff.** The 64,000-year epochs represent changing storm regimes. A seeded history varies characteristic runoff and the orientation and concentration of wet bands. The integrated rainfall at each point matches the original humidity-driven rainfall. The parent and inner domain share the same dated history. These epochs describe climate variability at landscape-evolution scale. [Tucker and Bras rainfall model](https://doi.org/10.1029/2000wr900065)
- **Thresholds.** In the irregular model, bedrock incision starts above a stream-power threshold evaluated from the current flow graph. A conservative edge flux augments low background creep once the local rock-strength-dependent wall slope is exceeded. The solver substeps with a bound from the maximum tangent mobility. [Roering, Kirchner and Dietrich on nonlinear hillslope transport](https://seismo.berkeley.edu/~kirchner/reprints/1999_29_Roering_nonlinear.pdf)
- **Combined trial.** Regions of differential uplift vary independently of the present tectonic field. The fine domain starts with a 20 m-amplitude outcrop field containing bands at 48 m and 155 m. The starting surface is measured separately to show how much roughness was already present. The input is deliberately synthetic at these scales. The centred coordinates and seed reproduce these lab sites and their nested grids.

The measured fluvial set includes Verdon Gorge, sandstone benches and tributaries from Canyonlands, and the soft-rock scarps around Sheep Mountain Table in the South Dakota badlands. The Swiss Alps include glacial landforms. [Canyonlands geology](https://www.nps.gov/cany/learn/nature/geologicformations.htm) · [Sheep Mountain Table](https://www.nps.gov/places/sheep-mountain-table-overlook.htm)

The first block uses `lakes` as the sample ID and a lake-specific output directory. Repeat `weathered` at `alpine` and `coast` with their own inputs and output directories. Download the two additional GeoTIFFs and pass them as `--badlands` and `--canyonlands` to `compare.py` for the Alpine gallery. The download IDs are `Copernicus_DSM_COG_10_N43_00_W103_00_DEM` and `Copernicus_DSM_COG_10_N38_00_W110_00_DEM`.

```sh
oracle_coarse=/private/tmp/spherecraft-oracle-coarse/lakes.f32
oracle_fine=/private/tmp/spherecraft-oracle-fine/lakes.f32
oracle_runs=/private/tmp/spherecraft-oracle-lake-output
oracle_run "$oracle_runs/heterogeneous-rock.npz" --model irregular --k 0.0000017 --diffusivity .003 --slope-exponent 12 --geology 1.35
oracle_run "$oracle_runs/moderate-rock.npz" --model irregular --k 0.0000017 --diffusivity .003 --slope-exponent 12 --geology .85
oracle_run "$oracle_runs/storms-only.npz" --model irregular --k 0.0000017 --diffusivity .003 --slope-exponent 12 --storms
oracle_run "$oracle_runs/threshold-failure.npz" --model irregular --k 0.0000017 --diffusivity .00065 --slope-exponent 12 --rock-failure .004 --incision-threshold 19
oracle_run "$oracle_runs/weathered.npz" --model irregular --k 0.0000015 --diffusivity .0011 --slope-exponent 7 --geology 1.25 --initial-relief 20 --uplift-contrast .00013 --storms --rock-failure .0035 --incision-threshold 17
oracle_run "$oracle_runs/relief-uplift.npz" --model irregular --k 0.0000015 --diffusivity .0011 --slope-exponent 7 --geology .9 --initial-relief 13 --uplift-contrast .00013 --uplift-by-relief --storms --rock-failure .0035
oracle_coarse=/private/tmp/spherecraft-oracle-coarse/lowland.f32 \
oracle_fine=/private/tmp/spherecraft-oracle-fine/lowland.f32 \
oracle_run /private/tmp/spherecraft-oracle-lowland-output/space.npz --model space --dt 4000 --k .00000075 --diffusivity .004 --settling 1.3 --storms
```

### Results against the fluted baseline

| Site and surface | Off-channel roughness | 130–350 m relief | Incised density | Spacing CV (transects) |
| --- | ---: | ---: | ---: | ---: |
| Lake district, irregular baseline | 3.80 m | 12.3 m | 1.61 km/km² | .26 (188) |
| Lake district, layered and fractured rock | 7.25 m | 33.6 m | 0.73 km/km² | .33 (35) |
| Lake district, lower rock contrast | 5.42 m | 22.8 m | 1.11 km/km² | .34 (138) |
| Lake district, variable runoff only | 3.45 m | 11.6 m | 1.62 km/km² | .26 (194) |
| Lake district, threshold incision and slope failure | 5.79 m | 14.0 m | 1.85 km/km² | .31 (224) |
| Lake district, combined trial | 6.19 m | 27.4 m | 1.42 km/km² | .38 (132) |
| Lake district, local-relief uplift and gentler rock contrast | 6.05 m | 25.5 m | 1.37 km/km² | .36 (126) |
| Alpine, irregular baseline | 2.43 m | 10.6 m | 1.26 km/km² | .39 (92) |
| Alpine, combined trial | 5.01 m | 20.3 m | 1.72 km/km² | .40 (158) |
| Coast, irregular baseline | 4.99 m | 19.1 m | 2.37 km/km² | .38 (159) |
| Coast, combined trial | 8.64 m | 28.6 m | 2.27 km/km² | .42 (145) |
| Measured Swiss Alps | 5.10 m | 16.8 m | 0.95 km/km² | .55 (8) |
| Measured Verdon | 3.65 m | 13.4 m | 0.89 km/km² | .46 (9) |
| Measured Canyonlands | 4.00 m | 13.8 m | 1.13 km/km² | .36 (19) |
| Measured South Dakota badlands | 1.73 m | 4.1 m | 0.40 km/km² | .40 (1) |

- **Lake district.** Bedrock variation breaks ridges into ledges and scarps, and it removes many similar adjacent gullies. The original strong contrast also deepens individual ravines too much. The lower rock contrast produced a better balance of ledges, roughness and drainage. Its outlets needed up to 0.012 m of virtual routing fill. Variable runoff alone barely moved the spacing or density. Threshold incision and slope failure alone leave most of the visual fluting. The stronger combined variant grew highly dissected shoulders on the massif, and a raised flat hides the central lake in the ground view.
- **Alpine and coast.** The combined variant has more angular rock structure and a wider range of gully forms. In the Alps its initial off-channel roughness was 1.79 m and the final value was 5.01 m. It still has too many gullies on the smoother slopes. The Alpine spacing change is small. At the coast some ridges branch into the right scale of side valleys and some faces still look combed. The coastal run holds all 507,758 sampled wet elevations fixed.
- **Continental lowland.** SPACE increased 130–350 m relief from 2.5 to 5.3 m and deposited more than 2 m of sediment over 21.3% of the crop. The 95th-percentile thickness is 7.6 m. The channels and floors in the close view are still too angular and smooth to set a floodplain or meander target. [Lowland gallery](http://localhost:8000/valley_lab/oracle.html?site=lowland)
- **Lake outlet regression.** The combined variant holds the mask and bed fixed and still requires 147.30 m of virtual routing fill. The threshold-only run also worsened spill heights to 2.27 m. The bulk uplift forcing puts a median 96 m of uplift into dry terrain within 32–640 m of authored lakes. Applying it above local relief drops the median and 90th-percentile amounts to zero across that band. The follow-up combined that change with gentler rock contrast and omitted the incision threshold. It held all 8,688 sampled lake-bed elevations and footprints fixed, with a maximum virtual fill of 0.047 m across eight lakes. The lake in the matched ground view is visible again. This run took 457 s with peak RSS of 3.58 GiB. [Lake gallery](http://localhost:8000/valley_lab/oracle.html?site=lakes)

The present weathering runs are at 8,000-year inner steps. The timestep comparisons earlier on this page cover the preceding reference. The 32 m real DEMs support measured landform comparisons at these scales. Badlands rills and bed geometry can be narrower than the grid. Their gully-spacing estimate has only one qualifying transect in this crop.

The lower rock contrast is the strongest lake reference candidate for review. The local-relief uplift run shows another way to keep the broken ribs and an open lowland. The broader range of slopes is closer to the measured reference images than the fluted baseline. Phase 1a remains open for visual sign-off, with over-dense Alpine and coastal gullies and the lowland valley shapes still limiting the reference set.

## Channel initiation and visual sign-off

The new comparisons use the sampled unfiltered terrain at age zero, including the authored lake protection. Both initial-roughness switches are zero. The rock map varies erodibility laterally without exposing synthetic strata. The snapshots record the actual mesh-projected starting heights and use a shared land and off-channel mask to measure what changed during evolution.

The fluvial term uses `K × sqrt(max(Q − Q₀, 0)) × slope`, where the effective source area is `Q₀` expressed as the area receiving 1 m/year of runoff. Rainfall and transfers between the parent and inner grid still use full discharge. The cutoff changes the incision law, and the independent 32 m channel classifier uses its original area, grade and depth thresholds. The cited measurements relate slope and source area at channel heads. This prototype tests a discharge cutoff as the simpler control. [Montgomery and Dietrich on channel initiation](https://doi.org/10.1029/WR025i008p01907)

Calibration uses the Alpine massif with a target of 0.9–1.1 km/km². The Highland Plateau is reserved for frozen-parameter testing. A first sweep used \(K=1.65×10^{-6}\), routing exponent 7, rock contrast 0.62 and diffusivity 0.0035 m²/year. Increasing effective source area from 0.04 to 0.09 and 0.17 km² dropped density from 0.66 to 0.43 and 0.31 km/km². At 0.09 km², increasing creep to 0.0065 m²/year gave 0.32 km/km² and only 7.0 m of 130–350 m relief. This sweep suppressed too much incision. The second sweep strengthened incision while keeping a positive channel-start cutoff.

Spacing observations use the same eligibility rules as the exploration gallery and a wider 12.3 km window. The reported count is descriptive because nearby transects can overlap. The central 8.2 km remains the scoring window for relief, drainage density and timestep differences.

### Freeze the parameters before testing other sites

| Alpine calibration | Source area | Incision coefficient | Flow exponent | Creep (m²/year) | Incised density (km/km²) | 130–350 m relief | Off-channel roughness |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Selected | 0.020 km² | 2.05e-6 | 8 | .0035 | .99 | 11.63 m | 2.13 m |
| More concentrated flow | 0.024 km² | 1.70e-6 | 12 | .0030 | .93 | 10.88 m | 2.05 m |
| Stronger incision, higher cutoff | 0.045 km² | 2.25e-6 | 8 | .0030 | .75 | 11.83 m | 2.05 m |
| Strongest incision, highest cutoff | 0.075 km² | 2.40e-6 | 8 | .0025 | .58 | 12.31 m | 2.13 m |
| Lower creep | 0.050 km² | 2.25e-6 | 8 | .0016 | .83 | 14.16 m | 2.85 m |
| Lower creep, stronger rock contrast | 0.070 km² | 2.25e-6 | 8 | .0016 | .65 | 14.33 m | 2.76 m |
| Measured Verdon | — | — | — | — | .89 | 13.38 m | 3.65 m |

The selected run keeps more side valleys than the lower-creep tests, which deepen a few of the surviving cuts and leave broad slopes between them. The settings were frozen after the alpine comparison and transferred unchanged to the lake district, plateau and coast. The plateau was held out from this calibration. The lowland uses the earlier sediment-bearing SPACE setup, re-run at half step for this review.

### Results and visual gate

The [paired gallery](http://localhost:8000/valley_lab/signoff.html) has one run per site with its measured comparison. A three-value cell shows the simulated start, the simulated finish and the measured terrain in that order. The wider spacing window brings the Verdon and Canyonlands counts to 20 and 32. Counts of four on the simulated plateau and five at the measured lowland still provide little support for a spacing comparison.

| SphereCraft site and measured comparison | Incised density (km/km²) | 130–350 m relief (m) | Off-channel roughness (m) | Eroded / measured spacing CV (transects) |
| --- | ---: | ---: | ---: | ---: |
| Alpine · Verdon | 0.07 / 0.99 / 0.89 | 7.64 / 11.63 / 13.38 | 1.14 / 2.13 / 3.65 | .38 (88) / .54 (20) |
| Lake district · Annecy | 0.00 / 1.44 / 0.88 | 2.70 / 15.10 / 11.15 | 0.36 / 3.60 / 3.18 | .30 (290) / .45 (23) |
| Held-out plateau · Canyonlands | 0.16 / 0.55 / 1.13 | 5.99 / 5.58 / 13.77 | 1.06 / 0.87 / 4.00 | .31 (4) / .45 (32) |
| Steep coast · Big Sur | 0.09 / 2.11 / 1.85 | 7.36 / 18.94 / 11.98 | 1.25 / 4.46 / 3.82 | .38 (208) / .42 (133) |
| Continental lowland · Powder River | 0.00 / 0.45 / 1.24 | 2.54 / 5.27 / 6.28 | 0.34 / 0.96 / 2.23 | .38 (9) / .56 (5) |

The within-run roughness audit also measures both surfaces on a common mask. It removes the union of the start and finish channel buffers, so a change in what counts as off-channel cannot explain the result. On that mask the alpine run goes from 1.13 to 2.13 m. The initial mesh projection differed from the sampled start by 0.073 m MAE. The same-band RMS of the actual change is 9.53 m in the 130–350 m band. That residual measures where the simulation changed the shape. Band RMS values do not add linearly. The signs of the before-to-after changes differ by site. For example, the plateau loses off-channel roughness and medium-scale relief.

| Site | Half-step height MAE | 95th-percentile height change | Incised F1, exact / one 32 m cell | Half-step density (km/km²) | Full / half elapsed (min) | Peak RSS (GiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Alpine | 1.82 m | 8.88 m | .81 / .92 | 1.03 | 5.5 / 19.0 | 3.38 |
| Lake district | 3.55 m | 17.02 m | .75 / .85 | 1.50 | 15.2 / 20.0 | 2.09 |
| Held-out plateau | 0.15 m | 0.66 m | .91 / .97 | 0.56 | 14.8 / 19.5 | 2.20 |
| Steep coast | 4.59 m | 24.49 m | .82 / .93 | 2.16 | 12.4 / 16.3 | 1.88 |
| Continental lowland | 1.12 m | 4.93 m | .79 / .91 | 0.47 | 13.2 / 17.7 | 2.21 |

Both the parent and inner timesteps were halved over the same 1.6 Myr. Elapsed time is per solve on the M1 Pro while other sites were running, except for the earlier full alpine calibration. Peak RSS is the greater measurement in each pair. Resampling, scoring and rendering are separate lab steps. No run meets both the earlier 1 m MAE and .95 exact F1 targets.

- **Alpine.** Both timesteps hit the density range. The main slopes are still smoother than Verdon and the steeper gullies look rounded or combed in places. The match in channel length does not establish the match in geometry.
- **Lake district.** The fluted cone remains conspicuous. Both timesteps preserve all 8,688 authored wet samples and the entire sampled lake footprint. Maximum virtual fill for routing drops from 3.090 m to 0.396 m at full step and 0.217 m at half step. The remaining fluting is more prominent than in the lower-contrast layered comparison.
- **Held-out plateau.** The frozen parameters preserve the broad plateau and cut a few side valleys. The canyons are sparser and shallower than in Canyonlands. All three sampled lake footprints and beds are unchanged. Maximum routing fill drops from 48.13 m to 25.42 m at full step and 24.10 m at half step. One basin still needs investigation as a potential terminal lake or unresolved outlet.
- **Steep coast.** The model cuts dense parallel ribs into the slopes. Big Sur also has dense drainage, and its relief is distributed more unevenly. Land steeper than 45° increases from 12.0% on the starting surface to 25.3% after erosion. The Big Sur comparison measures 0.4%.
- **Continental lowland.** SPACE leaves more than 2 m of sediment over 21.3% of the scored crop. The valleys are still smooth and angular and lack Powder River's meander belt, bars and terrace boundaries. The spacing statistic has too few samples for calibration here.

The [owner's mountain-valley image](../docs/reference/erosion-target-valley.png) shows continuous flat floors between steep, broken walls, with water following the floors. At 32 m, the alpine candidate has 2.9% of land below 5° and 42.8% above 35°. Verdon has 6.6% and 13.7%, and the measured Lauterbrunnen crop has 2.6% and 34.2%. The game lake district has 57.0% below 5°, mostly in the plain outside the massif. A slope histogram alone cannot tell whether flat ground forms a connected valley floor. The in-game floor and wall arrangement remains different from the target image.

**Phase 1a remains open.** A discharge cutoff can tune alpine channel density and create relief from the unfiltered surface. The transferred settings yield sharply different results across sites, and the images expose repeated ribs, weak plateau dissection and missing floodplain morphology. The paired candidates document those limits for review.

### Reproduce the paired gallery

Use the sampler and temporary Python environment from the earlier recipe. Save the Verdon, Annecy, Canyonlands, Big Sur and Powder River tiles outside the repository. The DSM tile IDs for Annecy, Big Sur and Powder River are `Copernicus_DSM_COG_10_N45_00_E006_00_DEM`, `Copernicus_DSM_COG_10_N36_00_W122_00_DEM` and `Copernicus_DSM_COG_10_N45_00_W106_00_DEM`. The metrics record the DEM projection, centre and checksum. Annecy and Big Sur display the flat water region from the DSM. Powder River is shown as an elevation surface at 32 m spacing. [Big Sur coastal retreat](https://pubs.usgs.gov/fs/2004/3099/) · [Powder River channel change](https://pubs.usgs.gov/publication/ofr20181012)

```sh
oracle_python=/private/tmp/spherecraft-oracle-env/bin/python
oracle_runs=/private/tmp/spherecraft-signoff-verification
oracle_render=/private/tmp/spherecraft-signoff-render
oracle_site=alpine
oracle_coarse=/private/tmp/spherecraft-oracle-coarse/$oracle_site.f32
oracle_fine=/private/tmp/spherecraft-oracle-fine/$oracle_site.f32
for step in 8000 4000; do
    "$oracle_python" -B tools/valley-lab/oracle/run.py "$oracle_coarse" "$oracle_fine" \
        "$oracle_runs/$oracle_site-$step.npz" --model irregular --dt "$step" \
        --k .00000205 --diffusivity .0035 --slope-exponent 8 --geology .62 \
        --unlayered-rock --channel-source-km2 .020
done
"$oracle_python" -B tools/valley-lab/oracle/signoff.py "$oracle_fine" \
    "$oracle_runs/$oracle_site-8000.npz" "$oracle_runs/$oracle_site-4000.npz" \
    earth-verdon "$ORACLE_VERDON_TIF" "$oracle_render/$oracle_site"
node tools/valley-lab/oracle/render.mjs "$oracle_render/$oracle_site" "valley_lab/gallery/signoff/$oracle_site"
```

Repeat with `lakes` and `earth-annecy`, `plateau` and `earth-canyonlands`, and `coast` and `earth-big-sur`. Add `--held-out` to `signoff.py` for the plateau. For `lowland`, use `earth-powder` and timesteps of 4,000 and 2,000 years with `--model space --k .00000075 --diffusivity .004 --settling 1.3 --storms`.

## Valley floor filling and critical slopes

The next [gallery](http://localhost:8000/valley_lab/floors.html) follows the owner's section 2.1 images. It compares a continuous gentle floor, a sharp floor-to-wall transition and water coverage derived from the resulting elevations. It pairs the same camera and site with each control and shows one cross-section through a depositional reach. The five concept images remain local references. [Owner's concepts](../EROSION_RIVERS_REVIEW_AND_PLAN.md#21-visual-target-owner-2026-11-26)

The irregular solve starts from the game's unfiltered land, with the original moderate rock contrast of 0.85 and its weathering provinces, fractured zones and strata. Runoff comes from the game's humidity and uplift from tectonic convergence. A 640 m relief map and bedrock competence vary fluvial erodibility, fine-grid creep and the edge gradient that activates slope failure. Coarse and fine erosion share the erodibility map. The 64 m parent uses its original uniform diffusion solver. Fine-grid edge flux moves loose material downslope once the local critical angle is exceeded. Its explicit timestep is limited by the largest transport rate. [On detachment and transport limitation](https://doi.org/10.1029/94WR00757) · [On critical hillslope gradients](https://seismo.berkeley.edu/~kirchner/reprints/1999_29_Roering_nonlinear.pdf)

1. **Uncapped fill control.** Route net excavated stock inside the nest, keep a mobile fraction, and distribute it to low-gradient reaches and the adjacent ground that drains into them. The accommodation varies with local relief. Each reach is limited by its allocated sediment, and unused stock can continue downstream.
2. **Bank-limited fill.** Use the lower enclosing bank at two cross-valley distances to cap the fill. Require divided-flow support and a nearby route on a 23° rotated grid before allocating soil along a D8 route. Allow deposited material to spread over a 42 m scale inside the available accommodation. Dry routes draining authored lakes stay fixed in this stage. The floor transform adds elevation only and reports the exact added volume. Deposition fades out when the routing surface requires 2–6 m of virtual fill. This excludes a failure where apparent floors in the early Alpine and coastal runs filled deep depressions that the priority flood had connected virtually. Their deposits reached 91 m and 82 m. With the guard, the maxima are 20 m and 19 m.
3. **Combined case.** Apply the bank-limited stage after the mapped wall solve. The lowland uses the sediment-bearing SPACE solve as its starting surface. The water toggle draws a separate shallow stage from the final topography and excludes water placed on virtual priority-flood steps. Each stage is estimated locally. Water continuity, lateral channel migration and sediment resuspension need further modeling.

The depositional stage tests long-term accommodation using the net eroded stock from the solved surface. It has no dated sequence of floods or model of migrating banks. The measures include land below 5°, land above 35°, connected terrain below 5° near a routed trunk and the share of its boundary within 64 m of terrain above 35°. Gradients use 16 m spatial smoothing. The floor metric traces connectivity from the channel-side area. A floor can be broad and gentle while lying far from a wall.

The alpine and lowland controls also test 160 kyr of curvature-driven outer-bank retreat before deposition. The bed is rerouted every 4 kyr. The bank erosion rate scales with discharge area, grade, bend curvature and local erodibility. The loose material adds to the estimated sediment stock. This is a small independent control inspired by the published process. The target is wider bottomland with bends the water itself develops. [Langston and Tucker's lateral erosion study](https://doi.org/10.5194/esurf-6-1-2018)

### What the images and measures show

These pairs score the same 8.192 km interior. The two slope percentages describe all dry land in that crop. The separate floor and wall measure describes the immediate surroundings of the connected floors.

| Site | Below 5°, before / after fill | Above 35°, before / after fill | Connected flat area, before / after (km²) | Filled area deeper than 2 m (km²) | Floor edge near a steep wall, after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Alpine | 3.00% / 3.06% | 42.19% / 42.19% | 0.28 / 0.32 | 0.21 | 2.6% |
| Lake district | 58.72% / 59.00% | 23.54% / 23.54% | 22.35 / 22.53 | 0.75 | 0.0% |
| Steep coast | 1.05% / 1.18% | 44.21% / 44.17% | 0.06 / 0.12 | 0.32 | 22.5% |
| Continental lowland | 22.45% / 23.07% | 2.78% / 2.76% | 4.85 / 5.76 | 1.06 | 0.7% |

- **Alpine.** The sediment reaches some narrow troughs and creates short low-gradient benches. The steep rock still occupies a large share of the crop, and the floor is discontinuous. The owner image has one dominant trough and a broader transition from bed to wall.
- **Lake district.** The lower-contrast rock retains fractured shoulders. Most of the new flat land lies in the surrounding plain. An uncapped stage on the archived lower-contrast run creates artificial embankments and reduces connected flat land from 21.87 to 17.98 km². The bank-limited stage preserves all authored lake beds and spill routes. The new larger-domain wall and fill run has 0.0105 m of maximum virtual spill fill before and after deposition.
- **Steep coast.** The mapped wall and incision run changes the character of the ravines and reduces land above 35° from 49.05% in the older control to 44.21% before deposition. High walls and snow still dominate. The deposited floor is narrow and water appears in disconnected segments in the shallow-stage view.
- **Continental lowland.** The independent orientation test removes the long diagonal embankment introduced by a single-grid fill. A cross-section shows gentle shoulders developing around the existing channel, while the floodplain meander target still has a much broader continuous floor and larger bends. The outer-bank trial removes 0.90 million m³ and increases connected floor area from 5.76 to 5.78 km² compared with fill alone. It does not establish a meander belt. The same alpine control yields essentially the same connected floor area as the fill.

Within the matched 4.096 km lake crop, switching critical-slope failure on moves finished shoulders locally. Overall land above 35° changes from 24.31% to 24.64%. This process alone has little effect on the floor or the dominant radial valley pattern. The maps and failure are shown as a combined control on the wider gallery, and the matched case isolates the critical-slope term.

The full Alpine and lake solves took approximately 12.4 minutes each, with peak RSS 2.31 and 2.45 GiB. The coast took 7.8 minutes and used 2.08 GiB. Deposition on the full domains took about 3–4 s per case. At matched 16 m spacing, changing the fine timestep from 8,000 to 4,000 years moves the combined surface by 3.37 m MAE. Incised-channel F1 is .55 exact and .69 within one 16 m cell. Sediment depth changes by 0.03 m MAE. The largest differences occur in the evolved bed upstream of the deposition step.

### Independent 8 m check

Both runs solve the same 8.192 km inner domain in the same 64 m parent. They use independently sampled game terrain, the same forcing and 1.6 Myr over 8 kyr steps. The comparison scores the central 4.096 km at a common 16 m spacing after antialiasing the 8 m output.

| Check | Height MAE | 95th-percentile change |
| --- | ---: | ---: |
| Unfiltered samples | 0.007 m | 0.024 m |
| Incision and wall failure | 25.07 m | 114.24 m |
| After deposition | 25.02 m | 114.24 m |
| Sediment depth alone | 0.061 m | 0.295 m |

Incised-channel F1 is .08 exact and .28 within one 16 m cell. The overview shows flutes of different width and position and broader breaks in the massif at 8 m. In the central crop the 16 m run puts sediment thicker than 2 m over 0.14 km². The 8 m run reaches 2 m only outside that crop. All 12,553 wet samples on the 8 m grid are unchanged, and the maximum virtual spill is 0.713 m at both stages, compared with 0.107 m at 16 m. The 16 m and 8 m matched solves took 2.9 and 28.3 minutes with peak RSS of 1.46 and 2.38 GiB. [16 m overview](gallery/floors/resolution/proto-overhead.jpg) · [8 m overview](gallery/floors/resolution/refined-overhead.jpg) · [Full measurements](gallery/floors/resolution/metrics.json)

An incision-only probe starts with the same initial parent runoff and takes one 8 kyr step with wall failure, creep and sediment omitted. On sampled land above 320 m, median discharge per mesh node drops from 15,687 to 7,033 m³/year at 8 m. Mean incision drops from 0.78 to 0.55 m in that first step. The incision law takes the square root of per-node discharge. The amount of routed water collected at a mesh node therefore matters before either wall failure or deposition. This probe isolates an early contribution to the resolution error.

**Phase 1a remains open.** The experiments create small credible sediment benches and retain the authored water. The images still lack a continuous mountain trough and a lowland meander belt. The numerical resolution check rules out this combined solve as a stable look reference.

### Reproduce

Use the previous sampler and Python environment. The full 16 m study uses 1025 × 1025 real game samples in a 49.152 km parent. Start the independent resolution check with `node tools/valley-lab/collect.mjs /private/tmp/spherecraft-floors-8 lakes 1025 8`. For the matched 16 m inner domain, use `node tools/valley-lab/collect.mjs /private/tmp/spherecraft-floors-16-matched lakes 513 16` or take the exact centre 513 × 513 samples of the existing 16 m tile. Use the same parent for the two solves and score only the central 4.096 km.

```sh
oracle_python=/private/tmp/spherecraft-oracle-env/bin/python
oracle_coarse=/private/tmp/spherecraft-oracle-coarse
oracle_fine=/private/tmp/spherecraft-oracle-fine
floor_runs=/private/tmp/spherecraft-floors-runs
floor_render=/private/tmp/spherecraft-floors-render
export MPLCONFIGDIR=/private/tmp/spherecraft-oracle-mpl
"$oracle_python" -B tools/valley-lab/oracle/run.py "$oracle_coarse/lakes.f32" "$oracle_fine/lakes.f32" \
    "$floor_runs/lakes.npz" --model irregular --k .0000017 --diffusivity .003 --slope-exponent 12 \
    --geology .85 --regional-transport --rock-failure .0025
"$oracle_python" -B tools/valley-lab/oracle/floor_review.py "$oracle_fine/lakes.f32" \
    /private/tmp/spherecraft-oracle-lake-output/moderate-rock.npz "$floor_render/lakes" \
    --critical "$floor_runs/lakes.npz"
node tools/valley-lab/oracle/render.mjs "$floor_render/lakes" valley_lab/gallery/floors/lakes
```

Run the same solve with the 8 m sample and the matched 16 m sample using separate outputs. Pass each sample and solve to `floor_resolution.py FIRST_SAMPLE FIRST_SOLVE SECOND_SAMPLE SECOND_SOLVE OUTPUT_JSON`. Use `--render` with a temporary folder to generate the input for the matched-resolution images. For the temporal check pair the matched 16 m run with `--dt 4000`. For the critical-slope control omit `--rock-failure` and leave the maps on.

## Incision convergence and routed floors

The original fine solver used total discharge at a mesh node. In a sheet of runoff, the flow entering a node scales with the physical width represented by that node. A convergent channel can carry the same flow across a change in grid pitch. The tests distinguish those regimes by dividing discharge by the larger of the nodal width and an empirical hydraulic width that increases with discharge. The 16 m reference width keeps the units of the existing incision coefficient. This is a simplified width model. [Pelletier's flow-routing analysis](https://doi.org/10.1016/j.geomorph.2010.06.001)

- **Steepest path.** Send each node's flow to one downhill receiver on the irregular mesh.
- **Unit width.** Keep divided flow and normalize the incision forcing by the hydraulic width.
- **Metric support.** Evaluate routing elevation, unit-width forcing and incision over a fixed Gaussian scale in metres.
- **Coupled hydraulic grid.** Route on a 16 m hydraulic grid taken from the current terrain on each step. Transfer that step's incision to the active terrain mesh. The independent meshes still evolve from their own samples with their own diffusion and critical-slope fluxes. The water imported from the parent is summed onto the hydraulic grid without losing volume. This test uses 24 m support for hydraulic quantities.

The pilot runs evolve the same 8.192 km lake domain for 160 kyr in the same parent. The 8 m solver starts from independently sampled game data. The initial elevation comparison has 0.007 m MAE. The table scores the central 4.096 km after bringing both results to 16 m. Incised channels are classified on the matched full domains before cropping. The report also records the earlier crop-boundary classifier.

| Method | Height MAE | Incised channel F1, exact / within 16 m | Incised density at 16 / 8 m (km/km²) |
| --- | ---: | ---: | ---: |
| Per-node discharge | 3.51 m | .08 / .31 | 1.34 / .69 |
| Steepest path | 3.42 m | .03 / .12 | 1.35 / .52 |
| Unit width | 2.62 m | .11 / .31 | 1.30 / .78 |
| Unit width with 40 m support | 0.97 m | .40 / .75 | .32 / .24 |
| Unit width with 72 m support | 0.47 m | .53 / .88 | .01 / .01 |
| Coupled hydraulic grid | 0.07 m | .87 / .97 | .52 / .50 |

Width normalization brought the mean lowering on the massif from 10.53 versus 7.47 m at the two pitches to 10.44 versus 9.49 m. Individual gullies still moved. The 72 m trial removed almost all incised tributaries and was dropped. The coupled trial retains substantial tributaries and keeps mean lowering on the massif at 16.45 m at both pitches.

The same coupled pilot at the alpine site reaches 0.10 m MAE and .92 exact channel F1, with .99 agreement within one cell. In a separate lake-district test over 320 kyr, halving the inner timestep while leaving the parent's timestep fixed gives 0.70 m and .79 exact F1 with changing subsurface layers. Keeping the lateral rock variation and omitting time-varying strata brings that pair to 0.31 m and .91. The full-duration runs include both rock treatments. [Alpine spacing data](gallery/convergence/pilot-alpine-coupled.json) · [Layered time control](gallery/convergence/layered-pilot-time.json) · [Lateral-rock time control](gallery/convergence/unlayered-pilot-time.json)

### Full-duration spacing check

Both pitches ran for 1.6 Myr. The classifier routes on each paired, matched full domain before scoring the centre.

| Lake-district method | Height MAE | Height difference, 95th percentile | Incised channel F1, exact / within 16 m |
| --- | ---: | ---: | ---: |
| Previous per-node discharge | 25.07 m | 114.24 m | .10 / .30 |
| Unit width with 40 m support | 18.19 m | 101.43 m | .31 / .51 |
| Coupled hydraulic grid with depth-varying rock | 0.34 m | 1.63 m | .84 / .97 |
| Coupled hydraulic grid with lateral rock only | 0.35 m | 1.66 m | .84 / .97 |

The coupled runs lower the massif by 150.15 and 150.12 m on average at 16 m and 8 m respectively. Classified channel density is .459 and .454 km/km². All authored wet samples stay fixed and the largest virtual spill fill is 0.010 m at both pitches. The same large cuts appear in the two hillshades. Fine walls and the exact footprints of small incised channels still differ. Active terrain spacing remains a real axis of the experiment. Elapsed times were 2.5 and 30.7 minutes under the concurrent lab runs. [16 m hillshade](gallery/convergence/coupled/proto-overhead.jpg) · [8 m hillshade](gallery/convergence/coupled/refined-overhead.jpg) · [Measurements](gallery/convergence/coupled-resolution.json)

The lateral-rock control keeps the spatial gain with slightly more classified channel length, .505 and .517 km/km² at 16 and 8 m. It preserves the authored lake samples at both pitches. It takes 2.9 and 28.4 minutes at the two pitches under the concurrent lab runs. [16 m hillshade](gallery/convergence/lateral-rock/proto-overhead.jpg) · [8 m hillshade](gallery/convergence/lateral-rock/refined-overhead.jpg) · [Measurements](gallery/convergence/unlayered-resolution.json)

### Timestep checks at 16 m

| Rock treatment and years per step | Height MAE | Incised channel F1, exact / within 16 m |
| --- | ---: | ---: |
| Depth-varying rock, 8,000 and 4,000 | 6.58 m | .64 / .84 |
| Depth-varying rock, 4,000 and 2,000 | 3.99 m | .71 / .86 |
| Depth-varying rock, 2,000 and 1,000 | 2.63 m | .73 / .88 |
| Depth-varying rock, 1,000 and 500 | 1.52 m | .80 / .90 |
| Depth-varying rock, 500 and 250 | 0.62 m | .953 / .980 |
| Lateral rock only, 8,000 and 4,000 | 3.45 m | .80 / .90 |
| Lateral rock only, 4,000 and 2,000 | 2.17 m | .77 / .89 |
| Lateral rock only, 2,000 and 1,000 | 1.88 m | .83 / .92 |
| Lateral rock only, 1,000 and 500 | 1.38 m | .89 / .96 |
| Lateral rock only, 500 and 250 | 0.70 m | .88 / .98 |

The lateral-rock pairs keep the parent's step fixed at 32 kyr. At the smallest tested timesteps, mean height error falls below 1 m and F1 reaches .98 within one cell. The active terrain pitch stays at 16 m in these tests. The independent 16 m versus 8 m comparisons use an 8 kyr step at both pitches. [500 and 250 year comparison](gallery/convergence/unlayered-time-500-250.json)

### Fixed process and direct floor prototype

`metric_process.py` bakes at a declared physical process spacing and applies its displacement to the independently sampled output terrain. For the 16 m process on the lake district, the two full-duration process heights agree exactly at shared vertices. Antialiasing the 8 m output for comparison gives 0.16 m height MAE and .89 exact incised-channel F1. This check tests a common physical model evaluated at two output pitches. The coupled solver is the experiment where the active terrain meshes are independent throughout.

The [routed floor gallery](http://localhost:8000/valley_lab/trunks.html) uses a selected trunk and its own downhill stage. Discharge includes the 49 km parent runoff. The floor width depends on discharge and bedrock. A lower-bank height limits the fill, and the scree apron meets the existing walls from below to limit artificial embankments. Both apron grade and reach use local relief. The wider side of the floor follows the lower shoulder. The model prescribes the geometry directly and records the resulting cut and fill volumes. The stage and plan coordinates are saved in metres and can be evaluated directly on another sampling grid. The shape leaves the existing lake beds and outlet tracks fixed.

| Reach | Length | Designed floor width | Gentle dry ground within the floor, before / after | Largest water component |
| --- | ---: | ---: | ---: | ---: |
| Lake district on the fixed-process bake | 2.48 km | 327–484 m | .71 / .71 km² | 100% |
| Continental lowland on the earlier SPACE surface | 3.03 km | 249–380 m | .04 / .60 km² | 100% |

The lake profile and water mask agree exactly at coincident 16 m and 8 m vertices. The water is continuous within the selected reach at both pitches and its stage falls downstream. Lake spill diagnostics are unchanged. The lowland establishes a broad bottom and continuous water where the depositional model produced patchy water and a small wedge of fill. Some of the floor-edge transitions remain too uniform, and the lake-district reach lies in the surrounding plain. The displayed reaches are local prototypes with tapered ends.

The alpine crop yielded only 258 m of uninterrupted eligible trunk with the lowland grade bound. Raising the allowed stage grade to 14% and testing a narrower profile still yielded 453 m. The prototype requires a supported reach of at least 960 m. This rules out the alpine crop as a demonstration of the wide mountain trough at these settings.

The next round adopts the coupled solver as a fixed-scale offline reference and extends the floor operator to the [connected network](#reference-specification-and-connected-floors).

### Reproduce the coupled pair

```sh
oracle_python=/private/tmp/spherecraft-oracle-env/bin/python
lake_parent=/private/tmp/spherecraft-oracle-coarse/lakes.f32
lake_16=/private/tmp/spherecraft-floors-16-matched/lakes.f32
lake_8=/private/tmp/spherecraft-floors-8/lakes.f32
oracle_runs=/private/tmp/spherecraft-convergence-full
coupled() {
    sample="$1"
    output="$2"
    shift 2
    "$oracle_python" -B tools/valley-lab/oracle/run.py "$lake_parent" "$sample" "$output" \
        --model irregular --k .0000017 --diffusivity .003 --slope-exponent 12 --geology .85 \
        --regional-transport --rock-failure .0025 --incision-width 16 --hydraulic-spacing 16 --incision-support 24 "$@"
}
coupled "$lake_16" "$oracle_runs/coupled-16.npz"
coupled "$lake_8" "$oracle_runs/coupled-8.npz"
"$oracle_python" -B tools/valley-lab/oracle/convergence.py "$lake_16" "$oracle_runs/coupled-16.npz" \
    "$lake_8" "$oracle_runs/coupled-8.npz" "$oracle_runs/coupled-resolution.json"
```

Use the same settings with `--dt 4000`, `--dt 2000` and `--dt 1000 --parent-ratio 8` at 16 m for the layered timestep comparisons. Use `--unlayered-rock --dt 500 --parent-ratio 64` and `--unlayered-rock --dt 250 --parent-ratio 128` for the finest lateral-rock pair. For the uncoupled support check omit `--hydraulic-spacing` and set `--incision-support 40`. Run `trunk_floor.py SAMPLE BAKE OUTPUT --parent PARENT` to fit the direct geometry, then use `--profile OUTPUT/metrics.json` with another sampled grid over the same domain to evaluate the same reach.

## Reference specification and connected floors

**Phase 1a is closed for the fixed-scale numerical reference.** The verified offline configuration uses a 16 m hydraulic grid with 24 m incision support, 16 m active terrain, regional transport and depth-varying lithology, a 500-year inner step, and an 8 kyr parent step. The gate is mean height change below 1 m on step halving and channel F1 of at least .95 within one 16 m cell. Keep exact-cell F1 as a diagnostic. Use the owner's concepts and measured DEMs as the visual standards for style work.

The 500-to-250-year layered-rock check over 1.6 Myr gives 0.62 m mean height change and .980 F1 within 16 m. The median channel-bottom shift over 409 paired transects is zero and the 95th percentile is 2 m. The 500-year bake took 13.9 minutes and 1.39 GiB peak RSS. Reproduce with the coupled command above using `--dt 500 --parent-ratio 16`, then `--dt 250 --parent-ratio 32` for the check. The 16 m and 8 m spacing comparison evolves the active terrain independently on two pitches and routes on one shared 16 m hydraulic grid. It gives 0.34 m and .97 F1 within 16 m at an 8 kyr timestep, whose larger temporal error appears in the table above. [Layered timestep audit](gallery/convergence/coupled-time-500-250.json) · [Layered spacing audit](gallery/convergence/coupled-resolution.json)

The lateral-rock route audit attributes 83 of 100 exact mask differences in its 500-to-250-year pair to the catchment-area gate. In 395 cross-sections the median channel-bottom shift is zero and the 95th percentile is 16 m. A 320 kyr pilot that forced the native-mesh transfer to match the hydraulic incision field more closely moved exact spacing F1 from .881 to .887. Mean height disagreement rose from 0.129 to 0.194 m, so the reference uses its original transfer. [Lateral timestep audit](gallery/convergence/reference-timestep-audit.json) · [Lateral spacing audit](gallery/convergence/reference-spacing-audit.json)

### Whole-domain river floors

`network_floor.py` fits every dry reach above a configurable discharge threshold of 3 million m³/year in these bakes. It inherits runoff from the 49 km parent and shares stage and geometry at junctions. Each authored lake component uses one outlet selected from the drainage graph. An existing high sill leaves the lake terminal. A spillway at an authored shoreline keeps the dry lake-footprint cells at authored stage and draws a 3.5 cm overflow film. Beds, levels and footprints of the authored lakes stay fixed. Coastal reaches meet sea level at their last graph edge. The lab records other routes reaching the sample boundary as open outlets. Each measured interior reach joins one connected water component in its own domain.

| Domain | Routed channel | Wet junctions | Wet lake inlets / spillways | Wet sea mouths | Gentle dry floor in central 8.2 km | Floor construction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Lowland | 80.2 km | 19/19 | — | 2/2 | 1.72 → 3.67 km² | 3.5 s |
| Lake district | 117.9 km | 27/27 | 6/6 and 6/6 | — | 13.70 → 13.87 km² | 4.0 s |
| Coast | 45.7 km | 7/7 | — | 5/5 | 0.03 → 0.19 km² | 3.6 s |
| Lake district, layered reference | 28.9 km | 7/7 | — and 2/2 | — | 4.98 → 6.00 km² | 1.3 s |

The network uses one smooth floor-to-shoulder transition. On the original lowland reach with its stage and width held fixed, the double slope peaks fall from 5 to 1 in 60 sampled banks. The gentle dry floor grows from 0.04 to 0.64 km² and the rendered reach remains connected. In the full network low-grade bends follow a width-scaled curve with the graph's endpoints held fixed. In the threshold control, raising discharge from 3 to 8 million m³/year reduced lowland channel length from 80 to 44 km. Some small channels still retain straight upstream sections. The deepest coast cut reaches 172 m, and the 95th percentile of cuts over modified ground is 24 m. The lowland's inherited diagonal facets remain visible outside the corridor. [Whole networks and matched views](http://localhost:8000/valley_lab/network.html) · [Lowland bank control](gallery/network/edge/transitions.json)

### Alpine trough

The bounded alpine stage fit works along two reaches. The longer one from the unfinished study ran 4.1 km before the new bend relaxation. The revised 4.02 km reach has a 212–217 m floor. A second 2.48 km reach runs through more substantial terrain. Each side samples its own shoulder rise and lithology at setbacks of 75–450 m. The inset channel moves toward the lower bank. On the shorter reach, wall-profile rise at the 10th to 90th percentiles covers 12–186 m on one side and 69–181 m on the other. Both new raster water masks are fully connected within their fitted reach. The ground views show fewer continuous pale banks. The high gullies still dominate parts of the view. The wider alignment still crosses a plain with little existing confinement.

Run `alpine_trough.py SAMPLE BAKE PARENT OUTPUT` to reproduce the geometry. The shorter fit uses `spherecraft-floors-16-matched/alpine.f32` and `spherecraft-convergence-full/alpine-direct-16.npz`. The wider fit uses `spherecraft-oracle-fine/alpine.f32` and `spherecraft-floors-runs/alpine.npz`. Both use `spherecraft-oracle-coarse/alpine.f32` as the parent under `/private/tmp`. The prepared assets are in `/private/tmp/spherecraft-next-trough/final-inner` and `final-wide`. [Alpine wall comparisons](http://localhost:8000/valley_lab/network.html?site=alpine) · [Wider alpine fit](http://localhost:8000/valley_lab/network.html?site=alpine-wide)

The full-domain floor gallery uses archived lowland SPACE, lake and coast bakes to preserve the prior terrain controls. The matched lake reference tab applies the same operator to the 500-year process bake. Run `network_floor.py SAMPLE BAKE PARENT OUTPUT`, then `node tools/valley-lab/oracle/render.mjs OUTPUT GALLERY_FOLDER proto water floor`. Use `--discharge`, `--floor-scale`, and `--meander` to tune stream initiation, floor width and bends. The lowland repeat uses `trunk_floor.py SAMPLE BAKE OUTPUT --profile PREVIOUS/metrics.json --single-transition`.
