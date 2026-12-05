"""Score a spawn candidate at the same support as the observed reference crops."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter

from compare import drainage
from signoff import route_agreement
from spawn_reference import DX, ground_cameras, planform, terrain_metrics


def read_surface(folder, series):
    meta = json.loads((folder / "metrics.json").read_text())
    spec = meta["series"][series]["render"]
    size, pitch = spec["size"], spec["spacing"]
    field = np.memmap(folder / f"{series}.f32", dtype="<f4", mode="r", shape=(size, size, 5))
    return meta, field, pitch


def score(folder, series):
    meta, field, pitch = read_surface(folder, series)
    if DX % pitch:
        raise ValueError("Candidate and reference must share a metric lattice.")
    size = len(field)
    trim = DX // pitch
    height, stage = np.moveaxis(field[::trim, ::trim, :2], -1, 0)
    wet = stage > -1e8
    stations = json.loads((folder / "stations.json").read_text())
    line = np.array(stations["path"], dtype=float)
    width = 2 * np.array(stations["half_water"])
    radius = (size - 1) * pitch / 2
    valid = np.max(abs(line), axis=1) < radius - 2 * DX
    start, stop = np.where(np.diff(np.r_[False, valid, False]))[0].reshape(-1, 2).T
    i = np.argmax(stop - start)
    interior = slice(start[i], stop[i])
    result = {
        "planform": planform(line[interior], width[interior], np.array(stations["stage"])[interior]),
        "terrain": terrain_metrics(height, stage, wet, line[interior] + radius),
        "groundPoses": ground_cameras(height, line[interior] + radius, count=3),
        "process": meta["measures"],
    }
    return result


def compare_fields(first, second, series):
    _, a, p = read_surface(first, series)
    _, b, q = read_surface(second, series)
    dx = max(p, q)
    if dx % p or dx % q:
        raise ValueError("Compare shared world samples on commensurate grids.")
    radius = min(p*(len(a)-1), q*(len(b)-1)) // 2
    def centre(field, pitch):
        r = radius // pitch
        mid = len(field) // 2
        view = slice(mid-r, mid+r+1, dx//pitch)
        return field[view, view]
    a, b = centre(a, p), centre(b, q)
    hw, lw = a[:, :, 1] > -1e8, b[:, :, 1] > -1e8
    delta = np.abs(a[:, :, 0] - b[:, :, 0])
    shared_wet = hw & lw
    stage = np.abs(a[:, :, 1] - b[:, :, 1])
    def routed(x, wet):
        smooth = gaussian_filter(x[:, :, 0], 48. / dx)
        return drainage(smooth, x[:, :, 1], wet, dx)[2]
    return {"scoredWidthM": 2*radius, "comparisonPitchM": dx, "samples": int(delta.size),
            "heightMAEM": float(delta.mean()), "heightP95M": float(np.quantile(delta, .95)),
            "maxHeightErrorM": float(delta.max()), "wetDifferences": int(np.count_nonzero(hw ^ lw)),
            "sharedWetSamples": int(shared_wet.sum()), "maxSharedStageErrorM": float(stage[shared_wet].max(initial=0)),
            "channelF1": route_agreement(routed(a, hw), routed(b, lw))}


def reference_ranges(candidate, references):
    """Use the same field definitions for the candidate and all three crops."""
    result = {}
    for family, keys in (
        ("terrain", ("under5", "over35", "hypsometricIntegral", "massifDrainageDensity", "frontValleysPerKm",
                     "hackExponent", "junctionAngleMedian", "gridDirectionShare")),
        ("planform", ("sinuosity", "wavelengthOverWidth", "wavelengthCV", "amplitudeCV", "skewMedian", "skewAbsMedian")),
    ):
        for key in keys:
            value = candidate[family].get(key)
            observed = [r[family][key] for r in references if r[family][key] is not None]
            target = [min(observed), max(observed)] if observed else None
            result[key] = {"value": value, "referenceRange": target, "references": len(observed),
                           "inRange": target[0] <= value <= target[1] if target and value is not None else None}
    key = "ridgeSinuosity"
    value = candidate["terrain"][key]["median"]
    observed = [r["terrain"][key]["median"] for r in references if r["terrain"][key]["median"] is not None]
    result[key] = {"value": value, "referenceRange": [min(observed), max(observed)], "references": len(observed),
                   "inRange": min(observed) <= value <= max(observed) if value is not None else None}
    key = "valleyWidthsByLocalCatchmentKm2"
    widths = {}
    for catchment, measure in candidate["terrain"][key].items():
        observed = [r["terrain"][key][catchment]["medianM"] for r in references
                    if r["terrain"][key][catchment]["count"] >= 20]
        value = measure["medianM"]
        target = [min(observed), max(observed)] if observed else None
        widths[catchment] = {"value": value, "referenceRange": target, "references": len(observed),
                             "inRange": target[0] <= value <= target[1] if target and measure["count"] >= 20 else None}
    result[key] = widths
    low_gradient = {}
    for measure in ("wavelengthOverWidth", "amplitudeOverWidth", "wavelengthCV", "amplitudeCV", "skewMedian", "skewAbsMedian"):
        value = candidate["planform"]["lowGradient"][measure]
        observed = [r["planform"].get("lowGradient", {}).get(measure) for r in references]
        observed = [v for v in observed if v is not None]
        target = [min(observed), max(observed)] if observed else None
        low_gradient[measure] = {"value": value, "referenceRange": target, "references": len(observed),
                                 "inRange": target[0] <= value <= target[1] if target and value is not None else None}
    result["lowGradientBends"] = low_gradient
    return result


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folders", type=Path, nargs="+")
    cli.add_argument("--series", default="field")
    cli.add_argument("--output", type=Path)
    cli.add_argument("--set-camera", action="store_true", help="Set the matched camera in the render manifest.")
    cli.add_argument("--compare", action="store_true", help="Measure overlap between two rendered lattices.")
    cli.add_argument("--reference-manifest", type=Path)
    args = cli.parse_args()
    result = {}
    references = []
    if args.reference_manifest:
        manifest = json.loads(args.reference_manifest.read_text())
        references = [r for r in manifest["series"].values() if "terrain" in r]
    if args.compare:
        if len(args.folders) != 2:
            cli.error("The overlap check needs two candidate folders.")
        overlap = compare_fields(*args.folders, args.series)
        print(json.dumps(overlap))
        if args.output:
            args.output.write_text(json.dumps(overlap, indent=2) + "\n")
        return
    for folder in args.folders:
        candidate = score(folder, args.series)
        if references:
            candidate["referenceRanges"] = reference_ranges(candidate, references)
        result[folder.name] = candidate
        if args.set_camera:
            path = folder / "metrics.json"
            metrics = json.loads(path.read_text())
            series = metrics["series"][args.series]
            series["groundPose"] = candidate["groundPoses"][0]
            series["detailFocus"] = series["groundPose"][2:4]
            for i, pose in enumerate(candidate["groundPoses"], 1):
                if f"comparison-{i}" in metrics["series"] and not metrics["series"][f"comparison-{i}"].get("source"):
                    continue
                metrics["series"][f"comparison-{i}"] = {
                    "render": series["render"], "source": args.series, "groundPose": pose, "detailFocus": pose[2:4],
                }
            path.write_text(json.dumps(metrics, indent=2) + "\n")
        print(folder.name, {key: val for key, val in candidate["planform"].items() if key != "bends"},
              candidate["terrain"], flush=True)
    if args.output:
        args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
