# Valley erosion lab

[Watershed teacher comparisons](http://localhost:8000/valley_lab/watershed.html) and [measurements and reproduction commands](WATERSHED.md) cover the shared river bake, fine drainage feedback and ice-flow trials.

See the [planet-fed climate trials](http://localhost:8000/valley_lab/cascade.html) and the [connected valley floors and alpine trough](http://localhost:8000/valley_lab/network.html). [Reference settings](ORACLE.md#reference-specification-and-connected-floors) and [measured terrain comparisons](http://localhost:8000/valley_lab/oracle.html) document the offline teacher.

Open [the live lab](http://localhost:8000/valley_lab/) or [the review gallery](http://localhost:8000/valley_lab/report.html) with `python3 server.py` running. The live lab uses WebGPU. Press **E** to cycle filters and **P** to cycle styles while the page has focus. Use **Check tile overlap** to test the current settings. The gallery includes five presets across the alpine, plateau, lowland, coastal, and spawn lake sites, with overhead and ground views in hillshade and the production ground material shader. It also includes low, mid, and high knob sweeps. The lab camera, lighting, and water display are diagnostic.

## Where this landed

The strongest change was upstream context. A regional bed evolution and a grade fit made the cuts follow drainage far better than shaping around flow sampled directly from the land. A soft, bounded valley cross-section with irregular regional drainage looks less engineered than the initial hard envelope. I still see long straight reaches in the alpine views and regular terracing around the lake district. The softer output can also lack the fine slope structure of RuneVision.

Measured on Chrome WebGPU with Apple Metal. Median depths use the lower of the two sides 160 m from the reach. A negative value means the route lies above at least one side at the median.

| Site | Unfiltered | RuneVision | Graded hybrid | Soft profiles | Irregular + soft + fine | Hybrid mean height change at half step |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Alpine | −21.5 m | −25.3 m | 66.4 m | 20.8 m | 15.1 m | 0.13 m |
| Plateau | 0.2 m | 0.3 m | 19.6 m | 15.0 m | 14.0 m | 0.04 m |
| Lowland | −8.3 m | −8.3 m | 1.0 m | 4.9 m | 0.7 m | 0.17 m |
| Coast | −2.3 m | −2.7 m | 9.9 m | 25.2 m | 24.4 m | 0.34 m |
| Lake district | −0.6 m | −0.6 m | 16.3 m | 8.8 m | 11.2 m | 0.29 m |

The irregular run uses its own computed routes. Its depth column measures how well its terrain supports those routes. On the coast, it reduced the share of reach length within 5° of a grid direction from 89% to 37%. In the lowland, it left 38% of sampled reaches with a lower side by more than 2 m. That is the worst alignment with the valley floor among the five irregular runs.

**Phase 1 is for visual review.** The graded hybrid retained or increased both target relief bands at every site and changed no authored wet sample. Its overlapping tiles matched bit for bit. The visual gate remains open. In particular, I would keep the alpine and lake district examples up during review because they expose the remaining shape problems.

## Cost and scope

- **Filter:** Soft profiles with the irregular guide and fine residual took 0.17–0.33 ms per buffered tile. Four hybrid transport steps took 0.43–0.83 ms. Twelve took 0.98–2.67 ms. The two step counts gave similar depth on these samples. Broad profiles alone lost the valley floor on the alpine and coastal sites.
- **Guide:** The regional route took hundreds of milliseconds over 20.48 km. Indexed GPU projection took 0.24–1.27 ms for a 185² tile with the reach index resident. The independent crop test agreed exactly at 15,616 samples per site. The full lab call, which uploads the sample fields and waits for both dispatches and height readback, took 12–30 ms. The index is regional scratch data, at 2.2–5.1 MB on these sites.
- **Detail:** The optional RuneVision residual is a high-pass filter over sampled RuneVision heights. These local filter timings exclude evaluation of those analytical heights. Use the switch to compare the resulting detail and leave it off to defer that work.
- **Boundaries:** The samples come from the game’s authored lake table, with wet ground fixed and a distance-based transition on shore. The seam check uses two independent tile dispatches sharing one regional drainage input. Neighboring regions, cube faces, LOD transitions, whole-planet drainage, and the game’s 2 m beds remain later gates.

The [exploration log](../neural_terrain_lab/EXPLORATION_LOG.md) records the trials and why some improved the numbers without improving the view.

## Reproduce

With the repository server running and Chrome available:

```sh
node tools/valley-lab/pilot.mjs valley_lab/gallery
node tools/valley-lab/gallery.mjs valley_lab/gallery all
node tools/valley-lab/gallery.mjs valley_lab/gallery/soft soft
node tools/valley-lab/gallery.mjs valley_lab/gallery/irregular irregular
node tools/valley-lab/refinement.mjs valley_lab/gallery
node tools/valley-lab/uplift.mjs valley_lab/gallery/uplift.json
```

Set `CHROME_PATH` to use a different Chrome executable. The tools can also export raw game terrain and geology for offline inspection with `collect.mjs /tmp/valley-inputs`.
