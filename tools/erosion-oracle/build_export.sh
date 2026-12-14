#!/bin/sh
# A game export of the erosion oracle, end to end (README.md "Building a game export"):
#
#   tools/erosion-oracle/build_export.sh NAME [DATA_DIR]
#
# 1. L0: the planet at 1 km under its tectonic history (run_level0.py --tectonic; about 8 min), DATA/l0-NAME
# 2. L1: the planet at 200 m from it (run_level1.py; about 1.5 h), DATA/l1-NAME
# 3. the game's atlas of the L1 ground alone (exportAtlas.mjs, GROUND_ONLY=1), DATA/game/NAME
# 4. the water from the ground the game draws: lakes, rivers and the ground's wetness for mires (flowWater.mjs;
#    about 15 min, 24 GB)
# 5. the checks: the water against the drawn ground (checkWater.mjs), the flats (oracle.flats), the landforms
#    (oracle.landform)
#
# A step whose output is already there is kept (delete it to rebuild it); the water and the checks always run.
# The planet's radius comes from ORACLE_RADIUS_M (default 131072; levels.R_PLANET) and must match the game samples
# DATA/inputs/planet-512.f32 and planet-1024.f32 (tools/planet-solve/sample.mjs) and the game (?planetRadius=).
# Logs: DATA/logs/NAME-*.log. The game opens it at wizard_game/standalone.html?planetCut=4&oracle=NAME.
set -e
NAME="$1"
[ -n "$NAME" ] || { echo "usage: build_export.sh NAME [DATA_DIR]" >&2; exit 2; }
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
D="${2:-$REPO/../spherecraft-erosion-data/oracle}"
PY="${PYTHON:-$REPO/neural_terrain_lab/.venv/bin/python}"
L="$D/logs"
mkdir -p "$L" "$D/game"

step() { echo "$(date '+%H:%M:%S') $*"; }

cd "$HERE"
if [ ! -f "$D/l0-$NAME/meta.json" ]; then
    step "L0 -> $D/l0-$NAME"
    "$PY" run_level0.py --tectonic --input "$D/inputs/planet-512.f32" --out "$D/l0-$NAME" > "$L/$NAME-l0.log" 2>&1
fi
if [ ! -f "$D/l1-$NAME/meta.json" ]; then
    step "L1 -> $D/l1-$NAME"
    "$PY" run_level1.py --l0 "$D/l0-$NAME" --game "$D/inputs/planet-1024.f32" --out "$D/l1-$NAME" > "$L/$NAME-l1.log" 2>&1
fi

cd "$REPO"
if [ ! -f "$D/game/$NAME/oracle.json" ]; then
    step "atlas -> $D/game/$NAME"
    GROUND_ONLY=1 node tools/erosion-oracle/game/exportAtlas.mjs "$D/l1-$NAME" "$D/inputs/planet-1024.json" "$D/game/$NAME" \
        > "$L/$NAME-export.log" 2>&1
fi
step "water -> $D/game/$NAME"
node --max-old-space-size=24000 tools/erosion-oracle/game/flowWater.mjs "$D/game/$NAME" "$D/l1-$NAME" "$D/inputs/planet-1024.json" \
    > "$L/$NAME-water.log" 2>&1

step "checks -> $L/$NAME-checks.log"
if ! {
    node tools/erosion-oracle/game/checkWater.mjs "$D/game/$NAME" &&
    (cd "$HERE" && "$PY" -m oracle.flats "$D/l1-$NAME" && "$PY" -m oracle.landform "$D/l1-$NAME")
} > "$L/$NAME-checks.log" 2>&1; then
    step "a check failed: $L/$NAME-checks.log"; exit 1
fi
step "done: wizard_game/standalone.html?planetCut=4&oracle=$NAME"
step "then render the validation poses: node tools/erosion-oracle/game/renderPoses.mjs OUT_DIR 'planetCut=4&labNoClouds=1&oracle=$NAME'"
