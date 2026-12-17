// Priority-flood fill (Barnes et al. 2014) of a grid: every cell rises to the lowest level at which water leaves it
// through the outlets (outlet[c] != 0). 8-connected. Build: clang -O3 -shared -fPIC -o libpfill.dylib pfill.c
#include <stdint.h>
#include <stdlib.h>

typedef struct { float z; int32_t c; } It;

static void push(It *h, int64_t *n, It v) {
    int64_t i = (*n)++;
    while (i > 0) { int64_t p = (i - 1) >> 1; if (h[p].z <= v.z) break; h[i] = h[p]; i = p; }
    h[i] = v;
}
static It pop(It *h, int64_t *n) {
    It top = h[0], last = h[--(*n)];
    int64_t i = 0, m = *n;
    for (;;) {
        int64_t l = 2 * i + 1;
        if (l >= m) break;
        int64_t r = l + 1, k = (r < m && h[r].z < h[l].z) ? r : l;
        if (h[k].z >= last.z) break;
        h[i] = h[k]; i = k;
    }
    if (m > 0) h[i] = last;
    return top;
}

void pfill(int32_t nx, int32_t ny, const float *z, const uint8_t *outlet, float *out) {
    int64_t n = (int64_t)nx * ny, size = 0;
    It *h = (It *)malloc(sizeof(It) * (size_t)n);
    uint8_t *seen = (uint8_t *)calloc((size_t)n, 1);
    for (int64_t c = 0; c < n; c++) {
        int32_t x = (int32_t)(c % nx), y = (int32_t)(c / nx);
        if (outlet[c] || x == 0 || y == 0 || x == nx - 1 || y == ny - 1) {
            seen[c] = 1; out[c] = z[c];
            It v = { z[c], (int32_t)c }; push(h, &size, v);
        }
    }
    static const int dx[8] = { 1, -1, 0, 0, 1, 1, -1, -1 }, dy[8] = { 0, 0, 1, -1, 1, -1, 1, -1 };
    while (size > 0) {
        It v = pop(h, &size);
        int32_t x = v.c % nx, y = v.c / nx;
        for (int k = 0; k < 8; k++) {
            int32_t X = x + dx[k], Y = y + dy[k];
            if (X < 0 || Y < 0 || X >= nx || Y >= ny) continue;
            int64_t d = (int64_t)Y * nx + X;
            if (seen[d]) continue;
            seen[d] = 1;
            out[d] = z[d] > v.z ? z[d] : v.z;
            It w = { out[d], (int32_t)d }; push(h, &size, w);
        }
    }
    free(h); free(seen);
}
