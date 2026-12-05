"""Download the three original public DEM and water tiles for lab recovery.

Files are only renamed into place after a complete HTTP response. Existing
files are not overwritten. The regional crops are built by spawn_reference.py.
"""
import hashlib
import json
from pathlib import Path
import sys
import urllib.request


DEM = ("S15_00_W068_00", "S13_00_W072_00", "S09_00_W077_00")
WATER = ("70W_10S", "80W_10S", "80W_0N")
output = Path(sys.argv[1])
output.mkdir(parents=True, exist_ok=True)
files = {}
for tile in DEM:
    base = f"https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_{tile}_DEM"
    files[f"{tile}-dem.tif"] = f"{base}/Copernicus_DSM_COG_10_{tile}_DEM.tif"
for tile in WATER:
    files[f"{tile}-jrc.tif"] = (
        "https://storage.googleapis.com/water-world/download2024/VER1-5/occurrence/"
        f"occurrence_{tile}_v1_5_2024.tif"
    )

manifest = {}
for name, url in files.items():
    path = output / name
    if not path.exists():
        partial = output / (name + ".partial")
        if partial.exists():
            raise FileExistsError(f"Inspect the incomplete download before retrying: {partial}")
        print(f"Downloading {name}", flush=True)
        with urllib.request.urlopen(url, timeout=120) as response, partial.open("xb") as stream:
            expected = response.headers.get("Content-Length")
            while block := response.read(1024 * 1024):
                stream.write(block)
        if expected is not None and partial.stat().st_size != int(expected):
            raise ValueError(f"Incomplete response for {name}")
        partial.rename(path)
    with path.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    manifest[name] = {"url": url, "bytes": path.stat().st_size, "sha256": checksum}
(output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(f"Verified {len(manifest)} reference files in {output}")
