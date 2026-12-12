#!/bin/sh
# Full oracle chain: planet L0 (1 km) -> planet L1 (256 m) -> site windows L2 (64 m), L3 (16 m) -> L4 riverbeds (4 m)
# -> review boards, diagnostics, training pairs.
#
#   tools/erosion-oracle/run_all.sh [DATA_DIR] [SITES...]
#
# DATA_DIR defaults to ../spherecraft-erosion-data/oracle next to the repository. Needs the game samples
# inputs/planet-512.f32 and inputs/planet-1024.f32 (tools/planet-solve/sample.mjs, see README.md).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
D="${1:-$REPO/../spherecraft-erosion-data/oracle}"
shift || true
SITES="${*:-alpine plateau lowland coast lakes}"
PY="${PYTHON:-$REPO/neural_terrain_lab/.venv/bin/python}"
cd "$HERE"
mkdir -p "$D/logs"

[ -f "$D/l0/meta.json" ] || "$PY" run_level0.py --input "$D/inputs/planet-512.f32" --out "$D/l0" > "$D/logs/l0.log" 2>&1
[ -f "$D/l1/meta.json" ] || "$PY" run_level1.py --l0 "$D/l0" --game "$D/inputs/planet-1024.f32" --out "$D/l1" > "$D/logs/l1.log" 2>&1

"$PY" -c "from oracle import diagnostics; [diagnostics.planet_report('$D/l%d' % L) for L in (0, 1)]" \
  > "$D/logs/planet-diagnostics.log" 2>&1

run_site() {
  s="$1"
  OMP_NUM_THREADS=3 "$PY" run_site.py --site "$s" --l0 "$D/l0" --l1 "$D/l1" --game "$D/inputs/planet-1024.f32" \
    --out "$D/sites" --levels 2 3 > "$D/logs/site-$s.log" 2>&1
  "$PY" run_riverbed.py --l3 "$D/sites/$s/L3" --out "$D/sites/$s/L4" >> "$D/logs/site-$s.log" 2>&1
  "$PY" review_site.py --site-dir "$D/sites/$s" --planet-l1 "$D/l1" --out "$D/review/$s" >> "$D/logs/site-$s.log" 2>&1
  "$PY" -c "from oracle import diagnostics; import json; [print(json.dumps(diagnostics.region_report('$D/sites/$s/L%d' % L))) for L in (2, 3)]" >> "$D/logs/site-$s.log" 2>&1
}

n=0
for s in $SITES; do
  run_site "$s" &
  n=$((n + 1))
  if [ $n -ge 3 ]; then wait; n=0; fi
done
wait
# window dependence: L2 solved in two windows a quarter window apart (alpine)
OMP_NUM_THREADS=5 "$PY" check_windows.py --parent "$D/l1" --site alpine --level 2 --game "$D/inputs/planet-1024.f32" \
  --out "$D/windows" > "$D/logs/windows.log" 2>&1
"$PY" export_training.py --sites "$D/sites" --planet-l1 "$D/l1" --out "$D/training" > "$D/logs/export.log" 2>&1
"$PY" make_report.py --data "$D" --out "$D/report" > "$D/logs/report.log" 2>&1
# training batch: BATCH=40 tools/erosion-oracle/run_all.sh  (about 15 min per window per worker; resumable)
if [ "${BATCH:-0}" -gt 0 ]; then
  "$PY" run_batch.py --l1 "$D/l1" --game "$D/inputs/planet-1024.f32" --out "$D/batch" --count "$BATCH" \
    > "$D/logs/batch.log" 2>&1
  "$PY" export_training.py --sites "$D/batch" --out "$D/training" >> "$D/logs/export.log" 2>&1
fi
echo "oracle chain complete: $D"
