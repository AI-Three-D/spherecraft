#!/bin/sh
# Builds liblemcore.dylib (macOS, OpenMP from Homebrew libomp) or liblemcore.so (Linux, GCC OpenMP).
# Builds to a temporary file and renames it, so running processes keep their loaded copy.
set -e
cd "$(dirname "$0")"
if [ "$(uname)" = "Darwin" ]; then
  OUT=liblemcore.dylib
  OMP=/opt/homebrew/opt/libomp
  if [ -d "$OMP" ]; then
    clang -O3 -mcpu=native -ffp-contract=off -shared -fPIC -Xpreprocessor -fopenmp -I"$OMP/include" -L"$OMP/lib" -lomp \
      -Wl,-rpath,"$OMP/lib" -o $OUT.tmp.$$ lemcore.c 2>&1 | grep -v "built for newer macOS" || true
  else
    clang -O3 -mcpu=native -ffp-contract=off -shared -fPIC -o $OUT.tmp.$$ lemcore.c
  fi
else
  OUT=liblemcore.so
  cc -O3 -march=native -ffp-contract=off -shared -fPIC -fopenmp -o $OUT.tmp.$$ lemcore.c -lm
fi
mv -f $OUT.tmp.$$ $OUT
echo built
