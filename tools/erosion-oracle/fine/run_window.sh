#!/bin/zsh
# One fine window, start to finish: bake the game's ground (GPU, needs the lab server), solve its water, run the
# finishing landscape evolution, solve the water again on the finished ground.
#
#   run_window.sh NAME POSE [AHEAD_M]        env: BASE (export, default t18kgnd), LEVEL (default l1-t18k),
#                                                 CENTRE_IJ (face-grid cell to centre on instead of ahead of POSE),
#                                                 POSES (pose file), FINISH ("--years ... " finishing arguments),
#                                                 STAGE (bake | finish | all, default all),
#                                                 BAKE_N, BAKE_CELLS (face grid and cells a side, default 32768 2048),
#                                                 SUB (bakeGround.mjs: each node the lowest of SUB x SUB samples)
# Writes $D/fine/NAME-a (baked) and $D/fine/NAME-b (finished), each with water (water.json, label/level/q/rcv, png).
# With SUB > 1 also $D/fine/NAME-d: the same window baked plain, the ground the game draws at the nodes (fineExport.mjs
# DRAWN_WINDOW: the rivers' levels and meanders on it).
set -e
NAME=$1; POSE=$2; AHEAD=${3:-2000}
D=/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle
ROOT=/Users/okkokauhanen/work/sphere/spherecraft
PY=$ROOT/neural_terrain_lab/.venv/bin/python
BASE=${BASE:-t18kgnd}; LEVEL=${LEVEL:-l1-t18k}; POSES=${POSES:-$ROOT/tools/erosion-oracle/game/poses.json}
FINISH=${FINISH:---years 30000 --Ke 0.01 --Qc 0.05 --D 0.005 --Dw 0.2}
STAGE=${STAGE:-all}; BAKE_N=${BAKE_N:-32768}; BAKE_CELLS=${BAKE_CELLS:-2048}
small() { $PY -c "from PIL import Image; Image.open('$1/water.png').resize((1024,1024)).save('$1/water-small.png')"; }
if [[ $STAGE == bake || $STAGE == all ]]; then
  test -e $D/fine/$NAME-a && { echo "$D/fine/$NAME-a exists"; exit 1; }
  cd $ROOT
  node tools/erosion-oracle/fine/bakeGround.mjs $D/fine/$NAME-a $BASE $POSES $POSE $BAKE_N $BAKE_CELLS $AHEAD 2>&1 | tr "\r" "\n" | grep -v " / " | tail -2
  if [[ ${SUB:-1} -gt 1 ]]; then
    test -e $D/fine/$NAME-d && { echo "$D/fine/$NAME-d exists"; exit 1; }
    SUB=1 node tools/erosion-oracle/fine/bakeGround.mjs $D/fine/$NAME-d $BASE $POSES $POSE $BAKE_N $BAKE_CELLS $AHEAD 2>&1 | tr "\r" "\n" | grep -v " / " | tail -2
  fi
  cd $ROOT/tools/erosion-oracle/fine
  $PY water_lab.py $D/fine/$NAME-a $D/$LEVEL > $D/fine/$NAME-a/water.log 2>&1; small $D/fine/$NAME-a
  tail -5 $D/fine/$NAME-a/water.log
fi
if [[ $STAGE == finish || $STAGE == all ]]; then
  test -e $D/fine/$NAME-b && { echo "$D/fine/$NAME-b exists"; exit 1; }
  cd $ROOT/tools/erosion-oracle/fine
  $PY finish_lab.py $D/fine/$NAME-a $D/$LEVEL $D/fine/$NAME-b ${=FINISH} > $D/fine/$NAME-b.log 2>&1
  $PY water_lab.py $D/fine/$NAME-b $D/$LEVEL > $D/fine/$NAME-b/water.log 2>&1; small $D/fine/$NAME-b
  tail -5 $D/fine/$NAME-b/water.log
fi
echo "window $NAME $STAGE done"
