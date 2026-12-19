# Handoff: stored oracle detail below L1 and a neural codec for it (2026-12-19)

Read `docs/erosion_review/HIERARCHY_2026-12-19.md` first (steps 1-13: how the game's runtime detail was calibrated
against the oracle's L2/L3, the noise floor, what is left). Last commit: 27aa250.

## The owner's goal

Store the oracle's finer level (below L1's 201 m) for the whole planet and draw it in the game, small enough for a
web engine: **under 30 MB for this planet** (radius 131 km), because the radius must be able to double (4x the
area). The landscape may change a bit for the savings, as long as nothing breaks visually with water. Try a
**neural codec** (owner's explicit interest) and compare it with classical coding. Measure **tile generation times
at runtime** for each approach.

The report must give:
- the inputs used to train the network(s);
- the network topologies tried;
- the error (metres: rms, p99, max; slope; spectrum bands; drainage/valley shape);
- whether it fails more on some landforms than others (mountains, hills, plains, coast, ice, lakes/flats);
- size (MB for the planet, bits per cell) and runtime tile generation time against today's.

Owner rules that apply: root causes, no patches; verify at many sites (region-wide metrics + random survey), not a
few spots; water must not break (rivers held, no perched lakes, no water on land; `water_delta.mjs`,
`lake_mask_delta.mjs`); clickable links to images and code in reports; commit only when asked; keep t18/t18f exports
and the fallback tag untouched; the owner may run Codex on the GPU (compare bench runs only when a control arm
agrees).

## What exists

- Oracle levels: L0 1 km, L1 201 m planet-wide (`spherecraft-erosion-data/oracle/l1-t18k`, `h.npy` float32 6 x
  1024 x 1024). L2 (N 4096, 50 m cells) and L3 (N 16384, 12.6 m) only as site windows from `run_site.py`
  (tectonic mode, low-pass coupling; L2 window 384 core + 64 halo, about 3 min CPU each; L3 768 + 128, 14 min).
- 12 L2 windows (g00-g11, Fibonacci land points spread over L1 relief) and 7 L3 windows (g01, g03, g04, g06, g08,
  g09, g11), durable copy: `spherecraft-erosion-data/oracle/hierarchy-2026-12-19/` (`by/gNN/L2|L3` with h.npy,
  target.npy = parent upsampled, meta.json, rock, Q, lakes...; `sites.txt`; drivers `run_l2.sh`, `run_l3.sh`,
  `bake_site.sh`, `cmp_all.sh`; `cmp/` comparison JSONs). The drivers' paths point there now.
- The game's drawn ground for any window: `tools/erosion-oracle/fine/bakeGround.mjs` with
  `WINDOW=face,N,i0+0.5,j0+0.5,cells` (+ `QUERY_EXTRA=` URL params).
- Stats: `tools/erosion-oracle/hierarchy/` (`terrain_stats.py`: slopes, flats, bands, lap_skew, across_share,
  axis_share, channels; `compare_site.py`, `tags.py`, `grid_phase.py`; `water_delta.mjs`, `lake_mask_delta.mjs`).
- The export can already splice finer site windows into the atlas: `tools/erosion-oracle/game/exportAtlas.mjs`
  with SITES_DIR (layer 6 header, window nodes in layers 7+, blended over the halo, coarse first; the shader side
  is `oracleWindow_d`). Not combined with the current VALLEY=1 / ORACLE_NODES=2 pipeline ("planet only").
- Current game export t18kcu9s: `oracle.bin.gz` 89 MB (L1 at 2x nodes, 6 layers), rivers 6 MB, lakes 3.5 MB.
- Tile generation timing pattern: `tools/perf/structuredPlanetWaterBench.mjs` (`tileGen.generateTile(address)` +
  `onSubmittedWorkDone`, `generationMs`).

## Numbers to start from

- Runtime model (L1 spline + meso gullies F 0.6 + relief) vs oracle: band powers within -0.15 / +0.10 log10; the
  L2-vs-L3 disagreement itself is 0.25 per site at 100-200 m. What stored data would add is shape: valleys that
  follow drainage below 400 m, no 201 m grid ripple (`grid_phase.py`: game 1.13, L2 1.03).
- Compression probe on the 12 L2 windows (row delta + LZMA): 7.3 bits/cell at 0.25 m, 6.3 at 0.5 m; the
  difference to L1 compresses no better (tectonic L2 drifts about 43 m rms even below 800 m). Raw L2 planet-wide
  6 x 4096^2 x 2 B = 200 MB; land share not yet measured (40 % assumed).
- L2 drifts about 55 m rms from L1 (tectonic mode): water would have to be solved on the stored level. A run tied
  to L1 (no own uplift) would keep the water near where it is and compress better; untested.
- L2 and L3 have an artefact of their own: long straight diagonal lines across flats (flat routing).

## Suggested plan

1. Measure the land share and decide the level: 64 m (L2) or 128 m (an L1.5, a quarter of the cells; probably the
   best cost/benefit, see the owner discussion). Try an L2 run tied to L1 (no tectonic uplift) at a few sites and
   compare its shape gain and its drift.
2. Training/test data: many more windows than 12. A codec for one planet is fitted to that planet's data, so the
   planet-wide level must be run anyway (about 230 L2 windows, 2.5 h CPU at four at a time; L1.5 cheaper). Hold out
   whole windows by landform for the error breakdown.
3. Baselines: (a) none (today's runtime detail); (b) classical: quantize + 2D predictor + entropy coding, and a
   wavelet lossy codec at 0.5-1 m error.
4. Neural codecs to compare (decoder must run in WGSL compute at tile generation):
   - conditional autoencoder: latent grid (e.g. 4-8 channels at 1/8-1/16 resolution), quantized + entropy coded;
     small conv decoder conditioned on L1 (and rock, Q) upsampled, predicting the residual;
   - neural field per region (hash grid / small MLP) with L1 as input;
   - zero-latent super-resolution L1 -> level (0 bytes; its error is the floor the codes must beat).
5. For each: MB for the planet, bits/cell, error (rms/p99/max m, slope, bands, `grid_phase`, valley alignment), error
   by landform, decode cost, and tile generation ms against today's (same tiles, same machine, control arm).
6. Water: solve on the decoded ground (never the original) in a few fine windows and run the water checks.
