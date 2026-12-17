#!/bin/zsh
# t18 at the owner's black-ellipse spot (four headings) and the three flat poses, each camera at its t14 height above the t18 ground.
cd /Users/okkokauhanen/work/sphere/spherecraft
S=/private/tmp/claude-501/s/339557054988/scratchpad/terrain
O=$S/cmp18
while read name pos look; do
  node tools/erosion-oracle/game/pose.mjs $O/b32-$name-t18.jpg $pos $look 'planetCut=4&labNoClouds=1&oracle=t18' > $O/b32-$name-t18.log 2>&1
done < $O/looks-t18.txt
while read name pos look; do
  node tools/erosion-oracle/game/pose.mjs $O/$name-t18.jpg $pos $look 'planetCut=4&labNoClouds=1&oracle=t18' > $O/$name-t18.log 2>&1
done < $O/flat-t18.txt
echo done
