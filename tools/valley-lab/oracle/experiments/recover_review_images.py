"""Recover identifiable, unmodified images embedded in the old session transcript."""
import base64
import hashlib
import json
from pathlib import Path
import sys


# Names correspond to the view_image calls whose order is explicit in the
# matching completed output. Do not guess names for filtered/missing outputs.
FRAMES = {
    18306: ["fault-debris-overhead", "fault-debris-ground-1", "fault-debris-ground-3"],
    18528: ["reference-beni-ground", "reference-huallaga-ground", "fault-debris-ground-1-repeat", "reach-bends-detail-1"],
    16509: ["shared-grade-overhead", "shared-grade-ground-1", "reference-madre-ground"],
    16519: ["shared-grade-ground-2", "shared-grade-ground-3", "reference-beni-ground-old", "reference-huallaga-ground-old"],
    19545: ["graded-banks-channel"],
    20034: ["relaxed-stage-channel"],
}
transcript = Path(sys.argv[1])
output = Path(sys.argv[2])
output.mkdir(parents=True, exist_ok=True)
manifest = {}
for line in transcript.open():
    record = json.loads(line)
    ordinal = record.get("ordinal")
    if ordinal not in FRAMES:
        continue
    images = [item for item in record["payload"]["output"] if item.get("type") == "input_image"]
    if len(images) != len(FRAMES[ordinal]):
        raise ValueError(f"Unexpected image count at transcript ordinal {ordinal}")
    for name, item in zip(FRAMES[ordinal], images):
        header, encoded = item["image_url"].split(",", 1)
        ext = {"data:image/png;base64": ".png", "data:image/jpeg;base64": ".jpg"}[header]
        data = base64.b64decode(encoded, validate=True)
        path = output / (name + ext)
        if path.exists() and path.read_bytes() != data:
            raise FileExistsError(f"Refusing to overwrite {path}")
        path.write_bytes(data)
        manifest[path.name] = {"transcriptOrdinal": ordinal, "sha256": hashlib.sha256(data).hexdigest()}
if len(manifest) != sum(map(len, FRAMES.values())):
    raise ValueError("Some requested transcript images were not found")
(output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(f"Recovered {len(manifest)} transcript images into {output}")
