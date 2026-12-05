# Neural terrain lab

Run `python3 server.py` from the repository root and open <http://localhost:8000/neural_terrain_lab/> in a WebGPU browser. Pick a region and erosion age, then drag any terrain view to orbit all three. The drainage and candidate maps show channel locations and lake footprints. The elevation-change map is relative to the proto-planet. The comparison table also measures the neural model directly against RuneVision.

## Cached terrain comparison

Open <http://localhost:8000/neural_terrain_lab/detail.html> to compare full 32 m terrain with four ways to reconstruct it from a smaller regional cache. The source can be the physical teacher's 1.6-million-year output or the game's RuneVision height, including its existing noise. The offline step evaluates the full terrain and encodes each region once. The online GPU dispatch reads quantized anchors and, for the residual decoder, packed signed 8-bit coefficients. It evaluates zero procedural height noise and builds zero drainage inputs. The lab separately regenerates the offline reference and routes water for comparison.

The neural decoder reconstructs overlapping 8 × 8 blocks of detail from their latent coefficients and blends them over 128 m cubic anchors. Shared decoder weights fit 32 training regions using height and slope losses. We chose topology on eight development regions by mean height error plus 0.35 times slope error in metres per sample. The separate 64 m neural interpolator learns a correction from 16 nearby anchors and the sample's position within the cell. The last eight regions test all chosen methods outside the training and selection sets. Each test region still supplies its own offline cache. The architecture comparison includes [a PCA linear bottleneck](https://www.igb.uci.edu/~pfbaldi/publications/journals/1989/NN_and_PCA.pdf) and draws on the use of [local learned features in GPU reconstruction](https://nvlabs.github.io/instant-ngp/).

| Method | Raw bytes per 5.12 km patch | Teacher mean error | RuneVision mean error | Teacher river F1 · 64 m | Teacher lake overlap |
| --- | ---: | ---: | ---: | ---: | ---: |
| 128 m cubic anchors | 3,370 | 0.57 m | 1.81 m | 90% | 92% |
| 64 m cubic anchors | 13,130 | 0.23 m | 0.35 m | 98% | 96% |
| 128 m anchors + six neural coefficients per block | 13,978 | 0.26 m | 0.81 m | 94% | 94% |
| 64 m anchors + 32-unit neural interpolation | 13,130 | 0.23 m | 0.41 m | 97% | 95% |

Table values are averages of the eight WebGPU holdout comparisons. Errors exclude samples where both surfaces are underwater. The byte counts exclude the shared weights and JSON transport overhead. A dense Float32 patch uses 103,684 bytes. On the Highland ridges demo in Chrome WebGPU with Apple Metal, the 64 m cubic reconstruction took **0.030–0.037 ms** of GPU time, the six-coefficient neural decoder **0.105–0.110 ms**, and the production RuneVision height dispatch **0.80–0.91 ms**. With the regional data in browser memory, per-patch unpack, upload, dispatch and GPU completion took about **0.4–0.5 ms** for those two cache paths. These are height measurements on 25,921 samples.

For 128 m anchors, the six-coefficient nonlinear decoder improved development height error from **0.373 m** (linear) to **0.236 m** at the same byte budget. Adding two more coefficients lowered it to **0.210 m** at 17,514 bytes. The 64 m cubic cache won overall on the separate holdouts. The strongest improvement came from the cached input resolution. The original live experiment had to build a drainage graph and upload 2,073,680 bytes of per-sample descriptors at runtime.

Reproduce the cached comparison from the same collected dataset as the live experiment. The offline trainers require Python with NumPy.

```sh
node tools/neural-terrain/prepare-detail.mjs /tmp/neural-terrain-data /tmp/neural-terrain-detail
OPENBLAS_NUM_THREADS=2 python3 tools/neural-terrain/train_detail.py /tmp/neural-terrain-detail neural_terrain_lab/detail --epochs 50
OPENBLAS_NUM_THREADS=2 python3 tools/neural-terrain/train_upsampler.py /tmp/neural-terrain-detail neural_terrain_lab/detail/decoder.json
node tools/neural-terrain/review-detail.mjs /tmp/neural-terrain-detail.png --all
```

The experiment uses handpicked regional patches. Cube-face and tile seams, game LOD coverage, cold disk/network streaming, and full game frame time need production measurements. Water solving and final material or micro-displacement passes remain outside the measured height path.

## Live erosion experiment

The GPU sampler loads the authored game world and uses its spherical height shader, seed and packed terrain uniforms. The lab disables authored lake beds, river carving and erosion-seed pits to let the regional simulation determine where water collects. RuneVision runs on the comparison height field. The proto-planet compiles out that filter and retains the other terrain bands. Each comparison samples a 5.12 km patch at 32 m spacing and shows the central 4.096 km. The halo moves open boundary conditions away from the comparison.

## Teacher and student

- **Teacher.** Priority-Flood computes the lowest spill surface. Each time step distributes rainfall downhill, incises bedrock with an implicit stream-power step, moves eroded material with the runoff, deposits sediment on shallow grades and traps it in flooded terrain. Conservative hillslope flux moves material across steep slopes. The ocean and patch edge set the base level. Uplift can be enabled for offline experiments. The implementation draws on published [landscape evolution models](https://arxiv.org/abs/1803.02977), [multiple-flow routing](https://arxiv.org/abs/1909.03176) and [Priority-Flood](https://arxiv.org/abs/1511.04463).
- **Student.** A shared 20–24–16–2 MLP predicts an elevation residual and a river-candidate score. The 938 learned parameters are compiled to WGSL. Inputs include the requested age, terrain slopes and curvature at three scales, and drainage descriptors from a single pass on the proto-planet. Model generation uses four ages from 0.4 to 3.2 million years. At zero years the height residual is exactly zero.
- **Water.** The lab routes each completed height field and checks lake depressions against their spill elevations. River F1 allows a two-cell tolerance. Lake overlap is intersection over union of retained lake cells. River-candidate recall is measured at exact cells with a fixed budget of 10% of eligible land cells. The baseline for candidate ranking is proto discharge at the same budget. A score identifies areas to check. It supplies no flow connections or verified lake boundaries.

The main view uses diagnostic relief rendering. The regional teacher has open raster boundaries, stylized rainfall and rock strength, approximate sediment dynamics, and 32 m spacing in the default run. The relief and water overlays expose those limits, including raster artifacts and channels narrower than a cell. Whole-sphere continuity, quadtree LODs and production materials require separate game tests.

## Initial results

Unweighted averages over eight held-out regions after 1.6 million simulated years.

| Height field | Mean height error vs. teacher | River F1 within 64 m | Lake overlap |
| --- | ---: | ---: | ---: |
| Proto-planet | 26.5 m | 50% | 36% |
| RuneVision | 31.0 m | 45% | 35% |
| Neural erosion | 7.5 m | 54% | 25% |

At a 10% search budget, the learned river guide recovers 58% of teacher river cells, versus 34% when ranking by proto discharge. Candidate recall measures where to look. It does not measure connected river length.

In Chrome WebGPU on Apple Metal, the model took about 0.14 ms of GPU time for 25,921 points with descriptors already uploaded. The full RuneVision height dispatch took about 1.1 ms. The prototype needed another 24–31 ms of CPU drainage and descriptor preparation, plus 2–6 ms for the inference call with upload and readback. The physical teacher took about 0.66 seconds per default patch. These measurements are for lab dispatches. The full terrain generation path still needs a speed test with drainage context cached across tiles and levels.

## Reproduce the model

With the local server running:

```sh
node tools/neural-terrain/collect.mjs /tmp/neural-terrain-data
node tools/neural-terrain/train.mjs /tmp/neural-terrain-data neural_terrain_lab/model-v3.json 24
node tools/neural-terrain/review.mjs /tmp/neural-terrain.png
```

The default split contains 40 training regions and eight geographically separate holdouts in `tools/neural-terrain/regions.json`. The model file includes the holdout scores. `CHROME_PATH` overrides the Chrome executable and `LAB_URL` overrides the server origin.

## Run a larger teacher simulation

The browser lets you set the number of steps for the displayed patch. For longer runs or a larger watershed, the offline runner snapshots the simulation roughly every 20 seconds and resumes when you repeat the same command. This example uses a 512 × 512 interval grid with 32 m spacing, a three-million-year age and 1,500 steps.

```sh
node tools/neural-terrain/collect.mjs /tmp/erosion-region --patch 21.062 139.185 513 32
node tools/neural-terrain/evolve.mjs /tmp/erosion-region custom-0 /tmp/erosion-highland 3000000 1500
```

Pass `auto` for 20,000-year steps or supply the steps explicitly. The optional final argument sets uplift in metres per million years. The output includes row-major Float32 heights and water levels, an Int32 array of downstream cell indices, a Uint8 river mask, sediment totals, and lake spill records. Use the same source grid and parameters when resuming. New teacher settings may require new training runs.
