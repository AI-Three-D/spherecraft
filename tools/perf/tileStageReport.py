"""Stage table from tileStageBench.mjs results: python tileStageReport.py RESULT.json [OUT.json]

Each pass time is normalised to the GPU's top clock by the reference kernel timed just before the tile
(ms x ref_top / ref, ref_top the 2nd percentile of all references; the Apple GPU steps its clock while idle).
Stages: passes grouped by what they do; the base-height pass split by the arms (meso = full - nomeso, relief =
full - norelief, water carve = as-loaded - nocarve, atlas spline and the rest = bare with no carve).
Medians over sites and repetitions, per depth (LOD) and kind (geometry = the streamer's first call, full = all types)."""
import json, sys
import numpy as np

STAGES = {
    "base height (atlas+meso+relief+carve)": ["Tile terrain 0"],
    "lake tile prep (water)": ["Prepare lake tile"],
    "biome / tile ids (+fused height)": ["Tile terrain 2", "Resolve rgba8unorm -> r8unorm"],
    "final height (micro)": ["Tile terrain 4"],
    "normals": ["Tile terrain 1"],
    "macro": ["Tile terrain 3"],
    "scatter": ["Tile terrain 5"],
    "climate": ["Tile terrain 6"],
    "coarse colour": ["CoarseColorBake"],
    "splat": ["GenPaddedTileMap", "GenPaddedSmoothSplatPair", "ComputePaddedSplat", "ComputePaddedSplatValidity"],
    "resolved colour": ["ComputeResolvedTerrainColor"],
}
DEBUG = ("DebugSplat",)

R = json.load(open(sys.argv[1]))
refs = [x["ref"] for a in R["results"] for s in a["sites"] for row in s["rows"] for x in row["reps"] if x.get("ref")]
ref_top = float(np.percentile(refs, 2))
print(f"reference kernel: top {ref_top:.3f} ms, median {np.median(refs):.3f}, p90 {np.percentile(refs, 90):.3f}")


def norm(x):
    return ref_top / x["ref"] if x.get("ref") else 1.0


def collect(arm_idx, tag, kind, depth):
    a = R["results"][arm_idx]
    out = []
    for s in a["sites"]:
        for row in s["rows"]:
            if row["tag"] == tag and row["kind"] == kind and row["depth"] == depth:
                for x in row["reps"]:
                    out.append((s["cls"], x))
    return out


def stage_ms(xs, names, normed=True):
    v = [sum(ms for k, ms in x["passes"].items() if k in names) * (norm(x) if normed else 1) for _, x in xs]
    return float(np.median(v)) if v else 0.0


arms = [a["arm"] for a in R["results"]]
full_i = [i for i, a in enumerate(arms) if a == "full"]
depths = sorted({row["depth"] for s in R["results"][0]["sites"] for row in s["rows"]}, reverse=True)
report = {"ref_top_ms": ref_top, "arms": arms, "by_depth": {}}
# control agreement: base height pass, first vs last full arm, and as-loaded vs control within each arm
for i, a in enumerate(arms):
    for kind in ("full",):
        x0 = collect(i, "as-loaded", kind, depths[0]); x1 = collect(i, "control", kind, depths[0])
        print(f"arm {i} {a:9s} base height as-loaded {stage_ms(x0, ['Tile terrain 0']):.3f} control {stage_ms(x1, ['Tile terrain 0']):.3f} ms "
              f"(raw {stage_ms(x0, ['Tile terrain 0'], False):.3f} / {stage_ms(x1, ['Tile terrain 0'], False):.3f})")
for depth in depths:
    rep = {}
    for kind in ("geometry", "full"):
        F = collect(full_i[0], "as-loaded", kind, depth) + collect(full_i[-1], "as-loaded", kind, depth)
        st = {k: stage_ms(F, v) for k, v in STAGES.items()}
        st = {k: v for k, v in st.items() if v > 0}
        t0 = lambda i, tag: stage_ms(collect(i, tag, kind, depth), ["Tile terrain 0"])
        idx = {a: arms.index(a) for a in arms}
        base_full = st.get("base height (atlas+meso+relief+carve)", 0)
        split = {}
        if "nomeso" in idx:
            split["meso gully filter"] = base_full - t0(idx["nomeso"], "as-loaded")
        if "norelief" in idx:
            split["ground relief"] = base_full - t0(idx["norelief"], "as-loaded")
        split["water carve"] = base_full - t0(full_i[0], "nocarve")
        if "bare" in idx:
            split["atlas spline + rest (bare, no carve)"] = t0(idx["bare"], "nocarve")
        gpu = float(np.median([x["gpuSpan"] * norm(x) for _, x in F]))
        wall = float(np.median([x["wall"] for _, x in F]))
        cpu = float(np.median([x["cpu"] for _, x in F]))
        maps = float(np.mean([len(x["maps"]) for _, x in F]))
        rep[kind] = dict(stages=st, base_split=split, gpu_span_ms=gpu, wall_ms=wall, cpu_encode_ms=cpu,
                         readbacks_per_tile=maps, sum_passes=sum(st.values()))
        # per landform: base height pass
        rep[kind]["base_by_landform"] = {c: stage_ms([p for p in F if p[0] == c], ["Tile terrain 0"])
                                         for c in sorted({p[0] for p in F})}
    report["by_depth"][depth] = rep
    g, f = rep["geometry"], rep["full"]
    print(f"\ndepth {depth}: geometry gpu {g['gpu_span_ms']:.2f} ms (wall {g['wall_ms']:.2f}, cpu {g['cpu_encode_ms']:.2f}, "
          f"readbacks {g['readbacks_per_tile']:.2f}); full gpu {f['gpu_span_ms']:.2f} ms (wall {f['wall_ms']:.2f})")
    for k, v in f["stages"].items():
        print(f"   {k:42s} {v:6.3f}")
    for k, v in f["base_split"].items():
        print(f"     base: {k:36s} {v:6.3f}")
    print("     base by landform:", {k: round(v, 3) for k, v in f["base_by_landform"].items()})
if len(sys.argv) > 2:
    json.dump(report, open(sys.argv[2], "w"), indent=1)
