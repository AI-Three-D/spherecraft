// finish.c: a short landscape evolution on a baked fine window, so its water finds a continuous way: rivers cut
// through the sills the coarser ground left across their valleys, sediment settles where the water slows (pits,
// lake floors, flats), and hillslope creep grades every cut and fill into the slopes around it. No shape is imposed:
// cuts and fills come only from the flow over the ground.
//
// One step (dt years): the water surface s = max(ground, lake level), filled by priority flood from the outlets
// (with a slight tilt toward them, so flats and lakes drain). Water and sediment go down that surface from the
// highest cell: on open ground to every lower neighbour in proportion to slope^1.1 (no grid-aligned channels), in a
// lake or filled hollow toward the outlet it was reached from. Per cell:
//   transport capacity  cap = Kt * Q * S            (m^3/yr; Q m^3/s, S the surface's slope)
//   more load than cap: the surplus settles here     (dz = (in - cap) / area per year)
//   else the bed erodes  e = Ke * Q^m * S^n * Q^p / (Q^p + Qc^p) (a channel head about Qc), at most (cap - in) / area
// then creep: dz += D * laplacian(z). Window edges and the sea are fixed outlets.
//
// cc -O2 -shared -fPIC -o libfinish.dylib finish.c
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

typedef int32_t i32;
typedef int64_t i64;
typedef struct { float z; i32 c; } HItem;
static int hl(const HItem *a, const HItem *b) { return a->z < b->z || (a->z == b->z && a->c < b->c); }
static void hpush(HItem *h, i64 *n, HItem it) { i64 i = (*n)++; h[i] = it; while (i > 0) { i64 p = (i - 1) / 2; if (!hl(&h[i], &h[p])) break; HItem t = h[i]; h[i] = h[p]; h[p] = t; i = p; } }
static HItem hpop(HItem *h, i64 *n) { HItem r = h[0]; h[0] = h[--(*n)]; i64 i = 0; for (;;) { i64 l = 2 * i + 1, s = i; if (l < *n && hl(&h[l], &h[s])) s = l; if (l + 1 < *n && hl(&h[l + 1], &h[s])) s = l + 1; if (s == i) break; HItem t = h[i]; h[i] = h[s]; h[s] = t; i = s; } return r; }

typedef struct {
    double dt, Ke, m, n, Qc, Kt, D, loss, area, dx, eps, pMfd, qPow, Dw;
} Params;

static const int DX[8] = {1, -1, 0, 0, 1, 1, -1, -1}, DY[8] = {0, 0, 1, -1, 1, -1, 1, -1};

// stats: [0] mean |dz| (m), [1] max cut, [2] max fill, [3] sediment leaving (m^3/yr), [4] cells under water
int finish_step(i32 nx, i32 ny, float *z, const float *lv, const uint8_t *outlet, const float *runoff, const float *srcSed,
                const Params *P, float *Qout, float *dzAcc, double *stats) {
    i64 N = (i64)nx * ny, hn = 0, k = 0;
    float *s = malloc(N * sizeof(float)), *F = malloc(N * sizeof(float));
    double *Q = calloc(N, sizeof(double)), *qs = calloc(N, sizeof(double)), *dz = calloc(N, sizeof(double));
    i32 *order = malloc(N * sizeof(i32)), *par = malloc(N * sizeof(i32));
    uint8_t *seen = calloc(N, 1);
    HItem *h = malloc(N * sizeof(HItem));
    for (i64 c = 0; c < N; c++) {
        s[c] = (isfinite(lv[c]) && lv[c] > z[c]) ? lv[c] : z[c];
        par[c] = -1;
        if (outlet[c]) { seen[c] = 1; F[c] = s[c]; hpush(h, &hn, (HItem){ F[c], (i32)c }); }
    }
    while (hn) {
        HItem it = hpop(h, &hn);
        i32 c = it.c, cx = c % nx, cy = c / nx;
        order[k++] = c;
        for (int t = 0; t < 8; t++) {
            int x = cx + DX[t], y = cy + DY[t];
            if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
            i32 q = y * nx + x;
            if (seen[q]) continue;
            seen[q] = 1; par[q] = c;
            float fl = F[c] + (float)P->eps;
            F[q] = s[q] > fl ? s[q] : fl;
            hpush(h, &hn, (HItem){ F[q], q });
        }
    }
    const double yr = 3.15576e7, A = P->area;
    double leaving = 0; i64 wetCells = 0;
    for (i64 c = 0; c < N; c++) Q[c] = runoff[c];
    for (i64 o = k - 1; o >= 0; o--) {
        i32 c = order[o], cx = c % nx, cy = c / nx;
        int wet = s[c] > z[c] + 0.01f;
        if (wet) { Q[c] -= P->loss * A / yr; wetCells++; }
        if (Q[c] < 0) Q[c] = 0;
        if (outlet[c]) { leaving += qs[c]; continue; }
        // receivers and slope
        i32 rc[8]; double w[8], wsum = 0, S = 0; int nr = 0;
        int filled = wet || F[c] > s[c] + 1e-4f;
        if (!filled) {
            for (int t = 0; t < 8; t++) {
                int x = cx + DX[t], y = cy + DY[t];
                if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
                i32 q = y * nx + x;
                if (!(F[q] < F[c])) continue;
                double d = (t < 4 ? 1.0 : M_SQRT2) * P->dx, sl = (F[c] - F[q]) / d;
                rc[nr] = q; w[nr] = pow(sl, P->pMfd) * (t < 4 ? 1.0 : M_SQRT1_2); wsum += w[nr]; nr++;
                if (sl > S) S = sl;
            }
        }
        if (nr == 0) {
            i32 p = par[c];
            if (p < 0) continue;
            int t = abs((p % nx) - cx) + abs((p / nx) - cy);
            double d = (t == 2 ? M_SQRT2 : 1.0) * P->dx;
            rc[0] = p; w[0] = 1; wsum = 1; nr = 1;
            S = F[c] > F[p] ? (F[c] - F[p]) / d : 0;
            if (filled) S = 0;   // a lake or filled hollow: still water, it carries nothing on
        }
        double q = Q[c];
        qs[c] += srcSed[c];   // the load of a river entering the window (m^3/yr)
        double cap = P->Kt * q * S, in = qs[c], out;
        if (in > cap) {
            double rate = (in - cap) / A;                          // m/yr
            double room = (F[c] - z[c]) + 0.5 * S * P->dx;         // up to the water's (or the fill's) level
            if (rate * P->dt > room) rate = room > 0 ? room / P->dt : 0;
            dz[c] += rate; out = in - rate * A;
        } else {
            double qp = pow(q, P->qPow), g = qp / (qp + pow(P->Qc, P->qPow));
            double e = P->Ke * pow(q, P->m) * pow(S, P->n) * g;
            if (e * A > cap - in) e = (cap - in) / A;
            double drop = 0.5 * S * P->dx;                         // never below the cell it drains to
            if (e * P->dt > drop) e = drop / P->dt;
            dz[c] -= e; out = in + e * A;
        }
        for (int r = 0; r < nr; r++) { Q[rc[r]] += q * w[r] / wsum; qs[rc[r]] += out * w[r] / wsum; }
    }
    // apply, then creep (5-point; fixed edges)
    double sumAbs = 0, maxCut = 0, maxFill = 0;
    for (i64 c = 0; c < N; c++) if (!outlet[c]) z[c] += (float)(dz[c] * P->dt);
    float *zz = malloc(N * sizeof(float));
    memcpy(zz, z, N * sizeof(float));
    double kd = P->D * P->dt / (P->dx * P->dx);
    for (i32 y = 1; y < ny - 1; y++) for (i32 x = 1; x < nx - 1; x++) {
        i64 c = (i64)y * nx + x;
        if (outlet[c]) continue;
        z[c] = zz[c] + (float)(kd * (zz[c - 1] + zz[c + 1] + zz[c - nx] + zz[c + nx] - 4 * zz[c]));
    }
    // sediment under standing water spreads much faster than soil creeps (it settles from suspension and slides
    // down the deposit's front): Dw on every edge with water on both sides (banks are not pulled in), flux form, stable sub-steps
    if (P->Dw > 0) {
        double kw = P->Dw * P->dt / (P->dx * P->dx);
        int nsub = (int)ceil(kw / 0.2);
        double k1 = kw / nsub;
        float *w = malloc(N * sizeof(float));
        for (int it = 0; it < nsub; it++) {
            memcpy(w, z, N * sizeof(float));
            for (i32 y = 1; y < ny - 1; y++) for (i32 x = 1; x < nx - 1; x++) {
                i64 c = (i64)y * nx + x;
                if (outlet[c]) continue;
                int wc = lv[c] > w[c] + 0.01f;
                double f = 0;
                const i64 nb[4] = { c - 1, c + 1, c - nx, c + nx };
                for (int k = 0; k < 4; k++) {
                    i64 d = nb[k];
                    if (wc && lv[d] > w[d] + 0.01f) f += w[d] - w[c];
                }
                z[c] = w[c] + (float)(k1 * f);
            }
        }
        free(w);
    }
    for (i64 c = 0; c < N; c++) Qout[c] = (float)Q[c];
    for (i64 c = 0; c < N; c++) {
        double step = z[c] - zz[c] + dz[c] * P->dt * (outlet[c] ? 0 : 1);
        dzAcc[c] += (float)step;
        sumAbs += fabs(dzAcc[c]);
        if (dzAcc[c] < maxCut) maxCut = dzAcc[c];
        if (dzAcc[c] > maxFill) maxFill = dzAcc[c];
    }
    stats[0] = sumAbs / N; stats[1] = maxCut; stats[2] = maxFill; stats[3] = leaving; stats[4] = (double)wetCells;
    free(s); free(F); free(Q); free(qs); free(dz); free(order); free(par); free(seen); free(h); free(zz);
    return (int)k;
}
