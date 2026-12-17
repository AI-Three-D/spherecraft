#!/bin/zsh
# L0 variants of the hill country: NAME "PROV overrides"
D=/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle T=/private/tmp/claude-501/s/339557054988/scratchpad/terrain
PY=/Users/okkokauhanen/work/sphere/spherecraft/neural_terrain_lab/.venv/bin/python
cd /Users/okkokauhanen/work/sphere/spherecraft/tools/erosion-oracle
name=$1; test -e $D/$name && { echo "$D/$name exists"; exit 1; }
PROV="$2" $PY $T/hills/prov0.py --input $D/inputs/planet-512.f32 --n-in 512 --N 256 --tectonic --out $D/$name > $T/hills/$name.log 2>&1 || { echo "$name failed"; exit 1; }
echo "$name done $(date)"
