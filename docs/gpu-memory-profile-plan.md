# GPU memory profile and detail-level plan

## First implementation

The startup screen now selects Low, Medium or High; Settings can change the selection by reloading the world. The selection is persisted, and `?detail=low`, `?detail=medium` or `?detail=high` starts directly with that tier. A reload is currently required to release and rebuild GPU pools safely; it resets the running world.

The first pass sizes the terrain pool and material atlases per tier, caps Low/Medium render dimensions, and avoids the prop and leaf atlases entirely when streamed assets are disabled. Low also uses coarser terrain selection, no grass, no volumetric/cirrus clouds and no whitewater simulation. These are visual tradeoffs, not just memory changes. The small terrain pool needs further travel and visual testing.

Measured on the same machine and viewport as the baseline: Low's 60 s nominal allocation was 231 MiB with a 249 MiB event-tracked peak at 1088 × 612 internal resolution; Medium's 15 s allocation was 954 MiB with a 962 MiB peak; High's 15 s allocation was 1,950 MiB with a 1,969 MiB peak. Low's earlier, more aggressive terrain selection caused continuous tile regeneration; raising its LOD threshold reduced the observed allocations from 57,633 to about 4,100 creation events over the same sample period. At 60 s all eight visible tiles were resident and its generation queue was empty. These measurements cover a stationary spawn only. Low's nominal peak leaves only about 7 MiB below 256 MiB, before driver overhead, so the hardware budget is not yet demonstrated and further reductions are necessary.

## Baseline (2026-12-10)

Profiled commit `7f9e67c00cedb54cd663ebc4a9bcc12ec65c315c` (origin/main) on an Apple M1 Pro, 32 GiB unified memory, Chrome headless WebGPU. The default game was loaded at a 1280 × 720 CSS viewport, device scale factor 1; the game's 1.5 pixel ratio produced a 1920 × 1080 canvas. Samples were taken 15 and 60 seconds after the quadtree manager became ready, with the default spawn camera stationary. The existing Low detail selector was also applied in a fresh run and sampled after 15 seconds. The only console error in the Low run was a missing `/favicon.ico`.

The probe intercepts successful `GPUDevice.createBuffer` and `createTexture` calls, sums descriptor sizes (including texture mips, layers, and samples), and subtracts resources explicitly destroyed before the snapshot. It uses 4 bytes per texel for `depth24plus`; all formats observed in these runs were recognized. These are **nominal WebGPU allocation sizes**, not a driver VRAM reading: hardware allocation granularity, compression, GPU heaps, staging, swapchain, browser/driver resources, invalid asynchronous allocations, delayed destruction and in-flight work are not included. Un-destroyed resources that became unreachable may remain counted; a JS wrapper finalized by GC does not prove that the underlying resource is gone. Thus neither a physical VRAM total nor a strict upper/lower bound can be inferred. Startup/transient peaks, later scenes, device-specific behavior and worker/GPU-process memory need separate measurement. The captures provide actionable resource accounting, not proof of a 256 MiB hardware budget.

| Checkpoint | Nominal WebGPU resources not explicitly destroyed | JS page heap used |
| --- | ---: | ---: |
| Default, 15 s | 2,172.4 MiB | 340.6 MiB |
| Default, 60 s | 2,205.8 MiB (2.15 GiB) | 345.6 MiB |
| Existing Low selector, 15 s | 2,172.4 MiB | 340.4 MiB |

The JS heap figure is Chrome `performance.memory.usedJSHeapSize`, including backing storage; it is not total browser process memory and must not be added again to the separately reported DevTools backing storage. The 60 s DevTools values were 17.3 MiB V8 used, 328.6 MiB backing storage, and 3.1 MiB embedder heap. The probe's bookkeeping contributes to the page heap. Shared unified memory means GPU and CPU numbers are not necessarily independent physical allocations.

A separate default run with allocation-event peak tracking reached 2,172.4 MiB nominal by its 15 s sample; no higher nominal high-water mark was observed earlier in that run. It does not cover later movement, resize or preset changes, and explicit destruction can precede physical release. The 60 s run above used an earlier version of the probe without event-based peak tracking.

Largest groups at 60 s, grouped by the creation call site (categories do not overlap):

| Allocation site | MiB | Notes |
| --- | ---: | --- |
| Terrain tile texture arrays | 1,098.7 | Nine arrays, 2,048 layers at 128²; the mipped normal array alone is 170.7 MiB. |
| Backend-created textures | 326.5 | Includes a 256 MiB 2048² × 12 procedural terrain atlas and a 24 MiB prop atlas. |
| Ground surface and albedo arrays | 234.7 | 144 MiB surface and 90.7 MiB albedo, both mipped. |
| Grass buffers | 149.0 | 96 MiB store and 48 MiB drawn blades dominate. |
| Water GPU data | 72.5 | Includes 40 MiB rivers and 16 MiB lake masks. |
| Whitewater simulation | 53.4 | Separate from water GPU data. |
| Postprocessing render textures | 39.6 | Excludes distortion, bloom, backend depth, and swapchain. |
| Lake tables, main allocations | 35.0 | Additional lake readback allocations are separate. |
| Volumetric cloud noise volumes | 29.7 | Does not include cloud render targets, shadows, or local volumes. |
| Distortion textures | 23.7 | Resolution-dependent. |

The remaining allocations explain the difference to the total; these groups are not a complete subsystem accounting. The default config already has `features.streamedAssets: false` while grass has its own path, so disabling the former is not equivalent to disabling all vegetation. The existing Settings “Detail level” applies only cloud settings in `GameUI`; `AssetStreamer` has separate quality presets and currently initializes as medium in `frontend.js`. Adaptive quality changes pixel ratio/FPS, not the fixed resource pools. Low and default have the same measured total at 15 s; this is not a measurement of a complete low-memory preset.

## Targets and budget

Use MiB consistently (256 MiB = 268,435,456 bytes). The low preset should aim for **at most 220 MiB of nominal app-owned GPU resources at peak**, leaving approximately 36 MiB within 256 MiB for implementation overhead. This is a planning allowance, not a guarantee: confirm actual dedicated/integrated GPU memory in platform tooling and adjust headroom from observed driver behavior. Budget at a fixed 1280 × 720 CSS viewport and a capped 1.0 render pixel ratio; also specify a maximum internal render size for larger or high-DPI displays. At 1.5 ratio, full-resolution render textures use 2.25 times the pixels. Include temporary overlap during startup, generation, resizing, tier switching and in-flight GPU work, not only steady state.

| Low budget candidate | Nominal peak MiB | Direction |
| --- | ---: | --- |
| Terrain resident pool and quadtree | 64 | Smaller layer pool, geometry-first residency, material pools allocated independently. |
| Ground materials and other atlases | 32 | Lower texture resolution and layer count; avoid unused legacy/prop atlases. |
| Vegetation, ecology and grass | 20 | Lower capacities and density, or disable expensive grass/forest paths. |
| Water, lake data and whitewater | 20 | Reduced bounded capacities, simpler water; disable whitewater simulation on Low if necessary. |
| Depth, HDR and postprocessing | 32 | Cap resolution, remove optional passes and reuse compatible transient targets. |
| Sky, atmosphere and clouds | 16 | Simpler sky/clouds, no volumetric clouds if needed. |
| Other persistent GPU resources | 16 | Geometry, uniforms, compute and miscellaneous assets. |
| Temporary and resize reserve | 20 | Reuse scratch and avoid simultaneous old/new pools. |
| **Total** | **220** | Validate the actual peak; these are design allocations, not measured results. |

Medium can initially target 512–1,024 MiB nominal and High roughly 2–3 GiB; tune on representative devices rather than promising a specific driver allocation. The current default is one measured configuration, not a validated High preset. Resolution, hardware limits, enabled effects and content all affect the result. Presets should degrade gracefully if an adapter cannot support their limits, and offer Custom overrides without silently claiming budget compliance.

## Implementation sequence

1. **Make accounting trustworthy.** Turn the probe into an optional in-app allocation registry, with semantic subsystem labels, buffer/texture sizes including mips and sample count, explicit destroys, current and peak totals, and unknown formats. Track shared ownership once, transient high-water marks and resource recreation; distinguish nominal estimates from platform GPU memory. Correct `TileStreamer`'s pool cap calculation: it sums level-zero bytes but `TileArrayPool` can allocate mip chains, notably normals. Treat this cap as one subsystem limit, not a global budget. Capture browser and platform GPU memory separately; ensure instrumentation does not keep resources alive.
2. **Create a single config-driven detail model.** Apply Low/Medium/High to `EngineConfig` before resource creation and route each tier to quadtree, grass/ecology, water, texture atlases, clouds and postprocessing. Extend the existing selector and persist the choice; merge the independent vegetation/cloud presets under it. Mark features as Custom when individual controls diverge. For changes requiring pool/atlas rebuilding, either safely rebuild after GPU work completes or clearly require a reload; do not allocate both full tiers simultaneously on Low. Preserve runtime/world versus renderer ownership and explicit backend binding contracts.
3. **Shrink terrain residency first.** Set an actual whole-pool limit and derive layer count from exact formats and mip sizes. Allocate geometry, detail material and coarse data independently, so distant/geometry-only tiles do not reserve full detail arrays. Investigate eliminating `splatIndex`/`splatValid` when the selected shader genuinely does not read them; verify bindings and fallback semantics before omitting them. Tune LOD, parent fallback, eviction and prefetch for a smaller pool. A 64 MiB pool is roughly 119 layers at the measured 0.536 MiB/layer, before quadtree overhead; fewer if the 64 MiB category includes buffers. Measure visual seams, churn and fast travel.
4. **Reduce material and atlas residency.** Audit whether the 256 MiB terrain atlas is consumed by the current ground-material path, and lazily skip it only where there are no consumers. Do the same for the prop atlas when assets are disabled. Expose ground texture size, layer counts and mips as tier settings; 1024² to 512² cuts texture bytes by about 75% for the same layers and mips. Consider supported compressed formats or shader-side generation only after checking WebGPU feature availability, color space and visual quality. Destroy generation scratch promptly after submitted work completes and avoid full-size duplicate scratch at startup.
5. **Bound grass and water.** Replace fixed grass `STORE_CAP` and LOD capacities with tier-driven capacities consistent with shaders, dispatch and indirect drawing; lower density and range together to avoid overflow. Bound water/whitewater/lake capacities and use a low-cost water path, with stable overflow behavior and no simulation allocations when disabled. Ensure ecology, masks and temporary readbacks are likewise sized or skipped.
6. **Bound screen effects and transitions.** Cap render dimensions and pixel ratio, use smaller targets where visually acceptable, disable optional passes and volumetric clouds on Low as necessary, and alias/reuse only compatible resources with non-overlapping lifetimes. Account for cloud history and postprocess targets as well as color/depth/swapchain. Destroy old targets safely around resize and setting changes, while budgeting any unavoidable coexistence.
7. **Measure and gate.** Exercise initial loading, ground/orbit/fast-flight, forest, coasts/rivers/lakes, weather, resizing, and repeated Low↔High changes. Record steady state and peak nominal allocations per subsystem, physical GPU/process memory from platform tools, JS heap and worker memory, load time, frame time, visible LOD/streaming failures and WebGPU errors. Test 720p Low, large/high-DPI windows under the internal cap, plus a discrete GPU and integrated GPUs. Gate Low at ≤220 MiB nominal peak and approximately ≤256 MiB actual GPU usage on representative hardware; document platform variance. Test preset wiring, budget arithmetic including mip chains, safe teardown/rebuild, and repeated switching; run existing tests and typecheck for public contract changes.

## Reproduce the nominal probe

From this branch, install the project's dev dependencies, serve the repository (for example `python3 -m http.server 18765 --bind 127.0.0.1`), then run:

```sh
node tools/perf/memory/profile.mjs 'http://127.0.0.1:18765/wizard_game/standalone.html?detail=high' /tmp/spherecraft-memory-profile.json
PROFILE_SECONDS=15 node tools/perf/memory/profile.mjs 'http://127.0.0.1:18765/wizard_game/standalone.html?detail=low' /tmp/spherecraft-memory-low.json
```

Set `CHROME_PATH` for Chrome elsewhere. `PUPPETEER_ROOT` can point at another checkout containing `node_modules`. The probe waits for the quadtree manager, samples after the requested elapsed seconds, forces a page JS GC before each sample and writes per-resource JSON. It also tracks the highest sum between creation and explicit destruction events, from navigation until each sample. Chrome's WebGPU support and flags differ by OS. Use platform tooling and full user-flow runs in addition to this headless probe.
