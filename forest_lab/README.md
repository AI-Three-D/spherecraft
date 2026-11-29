# Forest field lab

From the repository root, run `python3 server.py` and open
`http://localhost:8000/forest_lab/`. This is a self-contained WebGPU experiment;
it draws on demand and deliberately uses synthetic local terrain rather than the
game. Select the opaque or density control and change coverage and sun angle.
It currently runs a very expensive brute-force shader, so updates can take a
moment. Ground, ridge and aerial views are intentionally fixed for comparison.

The separate [near-field geometry control](geometry/) uses procedural polygonal
conifers, simple fern-like plants and shadow mapping on synthetic terrain. It is
a first step toward a detailed comparison scene, not yet a high-quality teacher
or an implementation of the production streamer. It currently draws on demand;
choose ground, edge, or aerial views. The canopy experiment and geometry control
do not yet share the same placement field, so they cannot yet be used for an LOD
transition comparison.

For automated captures, start the server and run
`node forest_lab/capture.mjs /private/tmp/forest-review`. Set `CHROME_PATH` if
Chrome is not at its macOS default location, and `FOREST_REVIEW_URL` if the
server uses a different port. The command produces screenshots and fenced GPU
timestamps when timestamp queries are available.

For the geometry control, run `node forest_lab/geometry/capture.mjs /private/tmp/forest-geometry-review`.
The same `CHROME_PATH` and `FOREST_REVIEW_URL` overrides apply.

The [design log](DESIGN_LOG.md) records research, rejected and provisional
choices, screenshots, timings, and the substantial limitations of this first
experiment. The lab is not integrated with the planet and is not a finished
forest renderer.

The in-game forest (`core/renderer/forest/`) is enabled with
`wizard_game/standalone.html?forest=1`: mesh trees near, octahedral impostors to 1.4 km, the realized canopy on the
terrain beyond and from orbit, cascaded shadows for every receiver, the forest's haze and light shafts, Hi-Z occlusion
of the last frame (shared with ground cover) and trunks in the obstacle table. See the 2026-11-29 entry of the
[design log](DESIGN_LOG.md). Bench and screenshots at fixed poses: `node tools/perf/forest/bench.mjs OUT [poses]`.

The [tree gallery](trees/) shows the production archetypes and tree shading without the planet:
`node forest_lab/trees/capture.mjs OUT "lineup:spruce:0:35,floor:beech:0:30"`.
