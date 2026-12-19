#!/bin/zsh
# water_test.sh NAME POSE L2_ROOT VARIANT=PRED_DIR ...: the water on a stored level's ground at one water pose.
#   For the tied L2 window(s) under L2_ROOT: an export per variant (truth: the oracle's own res; others: a codec's
#   decoding), the fine window ahead of POSE (6.3 m cells, 6.4 km) baked on today's export and on each variant, then
#   water_delta.mjs / lake_mask_delta.mjs (the drawn ground against today's rivers and lakes) and water_lab.py (water
#   solved on that ground). Output: $D/fine/cdx-NAME-<variant>/ and NAME-water.txt.
set -e
NAME=$1; POSE=$2; ROOT=$3; shift 3
D=/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle
R=/Users/okkokauhanen/work/sphere/spherecraft
PY=$R/neural_terrain_lab/.venv/bin/python
CPY=/Users/okkokauhanen/work/sphere/codec-venv/bin/python
OUT=$D/codec-2026-12-19/water/$NAME; mkdir -p $OUT
REPORT=$OUT/water.txt; : > $REPORT
bake() {  # bake EXPORT DIR
  [ -f $2/ground.f32 ] || (cd $R && node tools/erosion-oracle/fine/bakeGround.mjs $2 $1 tools/erosion-oracle/game/poses.json $POSE 32768 1024 2500 > $2.log 2>&1)
}
bake t18kcu9s $OUT/today
for v in truth "$@"; do
  tag=${v%%=*}; pred=${v#*=}; [ $tag = truth ] && pred=-
  ex=cdx-$NAME-$tag
  $CPY $R/tools/erosion-oracle/codec/build_stored.py t18kcu9s $ex $ROOT $pred >> $OUT/build.log
  bake $ex $OUT/$tag
  echo "== $tag: water_delta (today -> $tag)" >> $REPORT
  (cd $R && node tools/erosion-oracle/hierarchy/water_delta.mjs $OUT/today $OUT/$tag) >> $REPORT 2>&1
  echo "== $tag: lake_mask_delta" >> $REPORT
  (cd $R && node tools/erosion-oracle/hierarchy/lake_mask_delta.mjs $OUT/today $OUT/$tag) >> $REPORT 2>&1
done
for g in today truth ${@%%=*}; do
  [ -f $OUT/$g/water.png ] || (cd $R/tools/erosion-oracle/fine && $PY water_lab.py $OUT/$g $D/l1-t18k > $OUT/$g/water.log 2>&1)
  echo "== water solved on $g" >> $REPORT; grep -E "water bodies|bodies by area|largest|cells with Q" $OUT/$g/water.log >> $REPORT
done
echo "done $REPORT"
