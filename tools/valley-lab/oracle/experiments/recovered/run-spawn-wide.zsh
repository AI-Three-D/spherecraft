#!/bin/zsh
set -eu
p=/private/tmp/spherecraft-spawn
py=/private/tmp/spherecraft-oracle-env/bin/python
out=$p/$1
parent=$2
shift 2
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 VECLIB_MAXIMUM_THREADS=1
"$py" -Bu tools/valley-lab/oracle/watershed_teacher.py "$p/outer-32km/lakes.f32" "$p/feedback-32-handoff/lakes.json" "$out" --kind alluvial --regional-bake "$p/massif/$parent.npz" --spill-domain "$p/outer-32km/lakes.f32" --regional-smoothing-m 22 --gradual-shores --bankfull-ratio 3.2 --lateral-migration 1.42 --upstream-skew .2 --bend-span 13.5 --point-bars --river-field-input --close-views --natural-pitch 4 --natural-banks --lake-outlets native-first --route-outlets-to-parent --merge-spill-feeders --plunge-pools --wet-season --local-trunk --include-parent --trunk-origin-m 1520 1712 --connect-gullies --feeder-flow .045 --view-width 16384 --capture-crossings --aggrade-backwaters --sediment-runout 680 --soften-alluvial-spillways --fit-bank-stage --parent-cut-limit 16 --parent-port-slack 1500 --planet-reach-cell 62760 --respect-valley-grade --shore-survey "$p/repro-shore-lake6/lakes.f32" "$@" > "$out.log" 2>&1
node tools/valley-lab/oracle/river_field_reference.mjs "$out" --shared-bed-grade --recover-thin-bed > "$out/bed.log" 2>&1
"$py" -B tools/valley-lab/oracle/spawn_scores.py "$out" --series sharedBedGrade --reference-manifest "$p/spawn-graded-references/metrics.json" --output "$out-scores.json" > "$out-scores.log" 2>&1
