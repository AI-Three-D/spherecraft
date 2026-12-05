"""Assemble six matched renders with randomized, revealable identities."""
import argparse
import json
from pathlib import Path
from random import Random
from shutil import copyfile

from spawn_reference import REFERENCES


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("candidate_frames", type=Path)
    cli.add_argument("reference_frames", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--candidate-prefix", default="comparison",
                     help="Use productionBed-comparison for views sampled from the game bed.")
    args = cli.parse_args()
    shuffle = Random(922321)
    pairs, copies = [], []
    for i, (key, region, *_) in enumerate(REFERENCES, 1):
        for camera, title in (("detail", "Hillshade"), ("ground", "Ground view")):
            choices = [
                ("SphereCraft teacher", args.candidate_frames / f"{args.candidate_prefix}-{i}-{camera}.jpg"),
                (region, args.reference_frames / f"{key}-{camera}.jpg"),
            ]
            shuffle.shuffle(choices)
            pairs.append({"view": title, "images": []})
            for side, (label, photo) in zip(("a", "b"), choices):
                filename = f"{len(pairs)}-{side}.jpg"
                copies.append((photo, args.output / filename))
                pairs[-1]["images"].append({"source": filename, "name": label})
    for source, _ in copies:
        if not source.is_file():
            cli.error(f"Missing comparison image {source}")
    args.output.mkdir(exist_ok=True, parents=True)
    for source, target in copies:
        copyfile(source, target)
    (args.output / "pairs.json").write_text(json.dumps(pairs, indent=2) + "\n")


if __name__ == "__main__":
    main()
