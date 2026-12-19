#!/bin/zsh
# bake_window.sh L2_WINDOW_DIR OUT_DIR EXPORT [QUERY_EXTRA]: the game's drawn ground at the window's core cells (centres)
SITE=$1; OUT=$2; EX=$3; Q=${4:-}
read F N I0 J0 C <<< $(python3 -c "
import json;m=json.load(open('$SITE/meta.json'));r=m['region'];h=r['halo'];print(r['face'],r['N'],r['i0']+h+0.5,r['j0']+h+0.5,r['nx']-2*h)")
cd /Users/okkokauhanen/work/sphere/spherecraft
WINDOW="$F,$N,$I0,$J0,$C" QUERY_EXTRA="$Q" node tools/erosion-oracle/fine/bakeGround.mjs $OUT $EX tools/erosion-oracle/game/poses.json p33-mire > $OUT.log 2>&1
tail -1 $OUT.log
