#!/bin/zsh
# l1-t18 from l0-t18c (cold air dry, ice erosion 10), then the ground-only export and the water from the drawn ground.
D=/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle T=/private/tmp/claude-501/s/339557054988/scratchpad/terrain
PY=/Users/okkokauhanen/work/sphere/spherecraft/neural_terrain_lab/.venv/bin/python
for x in l1-t18 game/t18; do test -e $D/$x && { echo "$D/$x exists"; exit 1; }; done
cd /Users/okkokauhanen/work/sphere/spherecraft/tools/erosion-oracle
$PY run_level1.py --l0 $D/l0-t18c --game $D/inputs/planet-1024.f32 --out $D/l1-t18 > $T/l1-t18.log 2>&1 || { echo "L1 failed"; exit 1; }
echo "L1 done $(date)"
cd /Users/okkokauhanen/work/sphere/spherecraft
GROUND_ONLY=1 node tools/erosion-oracle/game/exportAtlas.mjs $D/l1-t18 $D/inputs/planet-1024.json $D/game/t18 > $T/export-t18.log 2>&1 || { echo "export failed"; exit 1; }
echo "export done $(date)"
node --max-old-space-size=20000 tools/erosion-oracle/game/flowWater.mjs $D/game/t18 $D/l1-t18 $D/inputs/planet-1024.json > $T/flow-t18.log 2>&1 || { echo "flow failed"; exit 1; }
echo "flow done $(date)"
