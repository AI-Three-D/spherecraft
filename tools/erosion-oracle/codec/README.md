# Stored level below L1: data, codecs, runtime path

The oracle's finer level (L2, 50 m cells, N 4096 a face) stored for the whole planet and drawn by the game in place
of the runtime meso gullies. Work of 2026-12-19 (`HANDOFF_NEURAL_CODEC_2026-12-19.md`); findings in
`docs/erosion_review/CODEC_2026-12-19.md`.

## The level

`ORACLE_TIE_TO_PARENT=1` (`oracle/levels.py`) runs a window tied to L1: the provinces' rock and climate, no uplift
history of its own, held to L1's low-pass every step. Its ground differs from L1 only below L1's scale (2.6-11.5 m
rms at 11 sites, no drift), so the water placed on L1 stays where it is, and the detail compresses well. Tectonic
windows (the default) drift 50-210 m from L1.

| Script | Does |
| --- | --- |
| `landforms.py` | Landform class of every L1 cell (coast, plateau, glaciated, dome, alpine, hilly, gentle) |
| `plan_windows.py` | The planet's L2 windows (562 with land), dominant class each |
| `pick_sites.py` | Random sites per class (the tile bench) |
| `../../../../spherecraft-erosion-data/oracle/codec-2026-12-19/run_tied.sh` | Tied windows, N at a time |

## Data and evaluation

- `data.py`: a window's res (L2 - L1 upsampled), land, and the conditioning the game has at runtime (L1 height,
  gradient, Laplacian, hardness, relief position, local relief).
- `classical.py`: quantise + MED + 16-context entropy (rate), 100 m storage, 8 x 8 DCT; `SAVE_PRED=` keeps the
  decodings, `PRED_SUB=` codes what a predictor leaves.
- `../../../core/world/terrain-generator/storedDetailCodec.js`, `pageRate.mjs`: the real coder (range coder, 64 x 64 pages decodable alone) and its size and
  decode time; `dump_windows.py` feeds it.
- `evaluate.py`: error (m, slope) and terrain statistics (`../hierarchy/terrain_stats.py`) of decodings against the
  oracle, per landform, with today's runtime ground (bakes) beside them.
- `nets.py`, `train.py`: zero-latent super-resolution, conditional autoencoder; `hash_fit.py`: per-window neural field.
- `export_decoder.py`, `wgslDecoder.js`, `../../perf/codecDecodeBench.mjs`: the CAE decoder in WGSL and its GPU time.
- `sheet.py`: hillshade sheets.

## Runtime path

An export's `detail.json` + `detail.bin.gz` (pages of 64 x 64 cells with a 2-cell apron, decoded, and a page table)
are loaded by `core/world/terrain-generator/planetCutPreview.js` and drawn by `storedDetail_d`
(`planetCutPreview.wgsl.js`): Catmull-Rom through the cells' centres, in place of the meso gullies where a page
exists. `?storedDetail=0` leaves it out. `build_stored.py` makes a test export (links to an existing export plus the
detail); `build_stored_bench.py` one with pages around the tile bench's sites; `bake_window.sh` bakes the drawn
ground at a window's cells.
