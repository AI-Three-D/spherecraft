"""Recover literal scratch scripts from completed shell heredocs in a Codex transcript.

This only recovers complete literal writes, not later patches or generated files. Run
against the original JSONL transcript, then inspect the manifest before using files.
"""
import hashlib
import json
from pathlib import Path
import re
import sys

transcript = Path(sys.argv[1])
destination = Path(__file__).parent / "recovered"
pattern = re.compile(
    r"cat\s*>\s*[\"']?([^\s\"']+\.(?:py|mjs|js|zsh|sh))[\"']?\s*"
    r"<<\s*[\"']?(\w+)[\"']?\s*\n(.*?)\n\2(?:\n|$)", re.S
)
records = {}
with transcript.open() as stream:
    for line in stream:
        record = json.loads(line)
        item = record.get("payload", {}).get("item", {})
        command = item.get("command", [])
        if item.get("type") != "CommandExecution" or item.get("exit_code") != 0 or not command:
            continue
        for match in pattern.finditer(command[-1]):
            original, _, body = match.groups()
            if not ("/private/tmp/spherecraft-spawn/" in original or original.startswith("$p/")):
                continue
            name = original.rsplit("/", 1)[-1]
            if name in records:
                raise ValueError(f"Multiple literal writes for {name}; inspect transcript manually")
            contents = (body + "\n").encode()
            records[name] = {
                "original": original,
                "transcriptOrdinal": record.get("ordinal"),
                "sha256": hashlib.sha256(contents).hexdigest(),
                "contents": contents,
            }

destination.mkdir(parents=True, exist_ok=True)
manifest = {}
for name, record in sorted(records.items()):
    path = destination / name
    if path.exists() and path.read_bytes() != record["contents"]:
        raise FileExistsError(f"Refusing to overwrite {path}")
    path.write_bytes(record.pop("contents"))
    manifest[name] = record
(destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(f"Recovered {len(manifest)} literal writes into {destination}")
