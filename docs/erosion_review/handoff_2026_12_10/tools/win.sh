#!/bin/zsh
# win.sh L0NAME OUTNAME : the L1 windows of the fixed validation set (cal/sites.txt), five at a time
D=/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle T=/private/tmp/claude-501/s/339557054988/scratchpad/terrain PY=/Users/okkokauhanen/work/sphere/spherecraft/neural_terrain_lab/.venv/bin/python
cd /Users/okkokauhanen/work/sphere/spherecraft/tools/erosion-oracle
test -e $D/cal/$2 && { echo "$D/cal/$2 exists"; exit 1; }
# the variant's constant overrides, as its L0 was built with (cal/prov-OUTNAME.txt)
export PROV="$(cat $T/cal/prov-$2.txt 2>/dev/null)"; echo "PROV=$PROV"
k=0
while read name dir score; do
  $PY $T/cal/site1.py --site dir:$dir --l0 $D/$1 --game $D/inputs/planet-1024.f32 --out $D/cal/$2/$name --levels 1 > $T/cal/w-$2-$name.log 2>&1 &
  k=$((k+1)); (( k % 5 == 0 )) && wait
done < $T/cal/sites.txt
wait
echo "windows $2 done $(date)"
