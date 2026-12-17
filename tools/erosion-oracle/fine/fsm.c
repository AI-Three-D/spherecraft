// fsm.c: standing water on a ground grid by fill-spill-merge (after Barnes, Callaghan & Wickert 2020/21: the
// depression hierarchy and its filling). No rule shapes the water: every hollow of the ground gets the runoff of
// its catchment, keeps what its open water evaporates at the level where inflow and evaporation balance, and
// passes the rest over its spill point to the hollow beyond, merging with it where both are full.
//
// Grid: nx * ny cells, z (m), 8 neighbours. outlet[c] != 0: water leaves there (window edge, sea).
// runoff[c]: m^3/yr reaching the ground's drainage from cell c (rain minus land evaporation, plus inflow from
// outside). loss[c]: m/yr a water surface over cell c loses beyond what the land around it would (lakeLoss of
// flowWater.mjs, by the cell's own climate: a window spans 100-200 km, a hot dry lowland and cold mountains; 0 fills
// every hollow that gets any water). area: m^2 per cell.
// Out: level[c] = the water surface over cell c (-INFINITY where dry), node[c] = its basin node (for labels).
//
// cc -O2 -shared -fPIC -o libfsm.dylib fsm.c
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

typedef int32_t i32;
typedef int64_t i64;

#define OUTLET 0

typedef struct {
    i32 parent, a, b;        // tree: children a, b (leaf: -1)
    i32 la, lb;              // leaves on each side of the saddle (overflow from one side enters the other here)
    float saddle;            // z where a and b meet (composite)
    float top;               // z where this node merges into its parent (or into the outlet)
    i64 cnt;                 // cells in the subtree at top
    i64 own0, ownN;          // own cells (ascending z) in the own list
    double I;                // water reaching the subtree, m^3/yr
    double lsum;             // loss of all the subtree's cells under water (sum of loss[c], m/yr), at top
    double xfer;             // water passed between the children over the saddle
    double over;             // water leaving the subtree over its top
    float level;             // water surface of the node's own pool (-inf: none)
    uint8_t full, pooled;    // full to top; children pooled above the saddle (composite)
} Node;

static Node *T;
static i32 *uf;
static float *ownZ;
static double *ownL;         // per own list: cumulative loss of the own cells up to and including each (m/yr)
static double AREA;

static i32 find(i32 x) { while (uf[x] != x) { uf[x] = uf[uf[x]]; x = uf[x]; } return x; }

static const float *gZ;
static const i64 *gJoin;
static int cmpJoinDesc(const void *p, const void *q) { i64 a = gJoin[*(const i32 *)p], b = gJoin[*(const i32 *)q]; return a > b ? -1 : a < b; }
static int cmpi(const void *p, const void *q) {
    i32 a = *(const i32 *)p, b = *(const i32 *)q;
    float za = gZ[a], zb = gZ[b];
    return za < zb ? -1 : za > zb ? 1 : (a < b ? -1 : a > b);
}

// Level where the loss of the base cells (baseLoss: the full children's, m/yr summed) and of the own cells under
// water, times AREA, is W; from the own cells' sorted heights and their cumulative loss. Sets full/over/level.
static void settle(Node *n, double W, double baseLoss, i64 base) {
    i64 own = n->ownN;
    double ownTot = own ? ownL[n->own0 + own - 1] : 0.0;
    if (baseLoss + ownTot <= 0) {
        n->full = W > 0 || base > 0; n->over = W > 0 ? W : 0;
        n->level = n->full ? n->top : -INFINITY;
        if (!n->full) n->over = 0;
        return;
    }
    double cap = (baseLoss + ownTot) * AREA;
    if (W >= cap) { n->full = 1; n->over = W - cap; n->level = n->top; return; }
    n->full = 0; n->over = 0;
    double target = W / AREA - baseLoss;   // loss the own cells under water may have
    // kk: own cells whose cumulative loss is within it (the lowest ones, under water)
    i64 lo = 0, hi = own;
    while (lo < hi) { i64 mid = (lo + hi) / 2; if (ownL[n->own0 + mid] <= target) lo = mid + 1; else hi = mid; }
    i64 kk = lo;
    if (kk < 1 && base == 0) { n->level = -INFINITY; return; }
    n->level = kk < own ? ownZ[n->own0 + kk] : n->top;
    if (base > 0 && n->level < n->saddle) n->level = n->saddle;
}

static void evaluate(i32 m);

// More water into leaf l, inside the subtree whose root is stop: re-evaluate the path up to stop.
static void inject(i32 l, double amount, i32 stop) {
    T[l].I += amount;
    i32 x = l;
    for (;;) {
        evaluate(x);
        if (x == stop) break;
        x = T[x].parent;
    }
}

static void evaluate(i32 m) {
    Node *n = &T[m];
    if (n->a < 0) { settle(n, n->I, 0.0, 0); n->pooled = 0; return; }
    for (int guard = 0; guard < 64; guard++) {
        Node *A = &T[n->a], *B = &T[n->b];
        n->I = A->I + B->I - n->xfer;
        if (A->full && B->full) {
            n->pooled = 1;
            settle(n, n->I, A->lsum + B->lsum, A->cnt + B->cnt);
            return;
        }
        n->pooled = 0;
        if (A->full && !B->full) {
            // A's overflow not yet passed on goes into B at the saddle
            double give = A->over - n->xfer;   // xfer counts A->B positive
            if (give > 1e-9) { n->xfer += give; inject(n->lb, give, n->b); continue; }
        } else if (B->full && !A->full) {
            double give = B->over + n->xfer;   // B->A counted negative
            if (give > 1e-9) { n->xfer -= give; inject(n->la, give, n->a); continue; }
        }
        n->full = 0; n->over = 0; n->level = -INFINITY;
        return;
    }
    n->full = 0; n->over = 0; n->level = -INFINITY;
}

// Post-order evaluation of every node under the outlet (children are created before their parents).
int fsm_solve(i32 nx, i32 ny, const float *z, const uint8_t *outlet, const float *runoff, const float *loss, double area,
              float *level, i32 *nodeOut, i32 *leafOut, i32 *stats) {
    i64 N = (i64)nx * ny;
    AREA = area;
    i32 *order = malloc(N * sizeof(i32));
    for (i64 c = 0; c < N; c++) order[c] = (i32)c;
    gZ = z;
    qsort(order, N, sizeof(i32), cmpi);
    i64 maxNodes = 2 * N + 2;
    T = calloc(maxNodes, sizeof(Node));
    uf = malloc(maxNodes * sizeof(i32));
    i32 *cellNode = malloc(N * sizeof(i32)), *leaf = malloc(N * sizeof(i32)), *owner = malloc(N * sizeof(i32));
    uint8_t *done = calloc(N, 1);
    // A basin that joins the outlet's region spills into the hollow below its spill point (spillTo: that cell's leaf,
    // OUTLET where it runs straight out), not out of the window: the outlet's region is all ground that drains out,
    // and its unfilled hollows lie on the way. Dropping that water left a lake on a river 4 m3/s short (r2 lake 2252)
    // while the flow sent the river through it.
    i32 *spillTo = malloc(maxNodes * sizeof(i32));
    i64 *joinAt = malloc(maxNodes * sizeof(i64));
    i32 nn = 1;
    T[OUTLET].parent = -1; T[OUTLET].a = T[OUTLET].b = -1; uf[OUTLET] = OUTLET; T[OUTLET].top = INFINITY;
    const int dx[8] = {1, -1, 0, 0, 1, 1, -1, -1}, dy[8] = {0, 0, 1, -1, 1, -1, 1, -1};
    i32 roots[8], rlow[8];
    for (i64 o = 0; o < N; o++) {
        i32 c = order[o], cx = c % nx, cy = c / nx;
        int nr = 0; i32 low = -1;
        for (int k = 0; k < 8; k++) {
            int x = cx + dx[k], y = cy + dy[k];
            if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
            i32 q = y * nx + x;
            if (!done[q]) continue;
            if (low < 0 || z[q] < z[low]) low = q;
            i32 r = find(cellNode[q]);
            int seen = 0;
            for (int t = 0; t < nr; t++) if (roots[t] == r) { seen = 1; if (z[q] < z[rlow[t]]) rlow[t] = q; }
            if (!seen) { roots[nr] = r; rlow[nr] = q; nr++; }
        }
        done[c] = 1;
        if (outlet[c]) {
            for (int t = 0; t < nr; t++) if (roots[t] != OUTLET) {
                T[roots[t]].parent = OUTLET; T[roots[t]].top = z[c]; uf[roots[t]] = OUTLET;
                spillTo[roots[t]] = OUTLET; joinAt[roots[t]] = o;
            }
            cellNode[c] = OUTLET; owner[c] = OUTLET; leaf[c] = OUTLET;
            continue;
        }
        if (nr == 0) {
            i32 L = nn++;
            Node *n = &T[L]; n->parent = -1; n->a = n->b = -1; n->la = n->lb = L; n->top = INFINITY; n->level = -INFINITY;
            uf[L] = L; cellNode[c] = L; owner[c] = L; leaf[c] = L;
            continue;
        }
        leaf[c] = leaf[low];
        int hasOut = 0;
        for (int t = 0; t < nr; t++) if (roots[t] == OUTLET) hasOut = 1;
        if (hasOut) {
            // the water crosses c and runs down its lowest neighbour on the outlet's side
            i32 down = -1;
            for (int k = 0; k < 8; k++) {
                int x = cx + dx[k], y = cy + dy[k];
                if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
                i32 q = y * nx + x;
                if (done[q] && q != c && find(cellNode[q]) == OUTLET && (down < 0 || z[q] < z[down])) down = q;
            }
            for (int t = 0; t < nr; t++) if (roots[t] != OUTLET) {
                T[roots[t]].parent = OUTLET; T[roots[t]].top = z[c]; uf[roots[t]] = OUTLET;
                spillTo[roots[t]] = down >= 0 ? leaf[down] : OUTLET; joinAt[roots[t]] = o;
            }
            cellNode[c] = OUTLET; owner[c] = OUTLET;
            continue;
        }
        i32 Rt = roots[0], Rl = rlow[0];
        for (int t = 1; t < nr; t++) {
            i32 M = nn++;
            Node *n = &T[M];
            n->parent = -1; n->a = Rt; n->b = roots[t]; n->saddle = z[c]; n->top = INFINITY; n->level = -INFINITY;
            n->la = leaf[Rl]; n->lb = leaf[rlow[t]];
            T[Rt].parent = M; T[roots[t]].parent = M; T[Rt].top = z[c]; T[roots[t]].top = z[c];
            uf[Rt] = M; uf[roots[t]] = M; uf[M] = M;
            Rt = M; Rl = z[rlow[t]] < z[Rl] ? rlow[t] : Rl;
        }
        cellNode[c] = Rt; owner[c] = Rt;
    }
    // own cells per node, in ascending z (counting sort by owner, in the sweep's order)
    i64 *cntOwn = calloc(nn + 1, sizeof(i64));
    for (i64 c = 0; c < N; c++) cntOwn[owner[c] + 1]++;
    for (i32 m = 0; m < nn; m++) cntOwn[m + 1] += cntOwn[m];
    ownZ = malloc(N * sizeof(float));
    ownL = malloc(N * sizeof(double));
    i64 *fill = calloc(nn, sizeof(i64));
    for (i64 o = 0; o < N; o++) {
        i32 c = order[o], m = owner[c];
        i64 at = cntOwn[m] + fill[m]++;
        ownZ[at] = z[c];
        ownL[at] = (loss[c] > 0 ? loss[c] : 0.0) + (at > cntOwn[m] ? ownL[at - 1] : 0.0);
    }
    for (i32 m = 0; m < nn; m++) { T[m].own0 = cntOwn[m]; T[m].ownN = cntOwn[m + 1] - cntOwn[m]; }
    // subtree counts and losses, and the runoff into each leaf (children before parents: creation order)
    for (i32 m = 1; m < nn; m++) {
        T[m].cnt = T[m].ownN + (T[m].a >= 0 ? T[T[m].a].cnt + T[T[m].b].cnt : 0);
        T[m].lsum = (T[m].ownN ? ownL[T[m].own0 + T[m].ownN - 1] : 0.0) + (T[m].a >= 0 ? T[T[m].a].lsum + T[T[m].b].lsum : 0.0);
    }
    for (i64 c = 0; c < N; c++) if (leaf[c] > 0) T[leaf[c]].I += runoff[c];
    // tops never set (a basin closed off by the grid's edge without an outlet): its own highest cell
    for (i32 m = 1; m < nn; m++) if (!isfinite(T[m].top)) T[m].top = T[m].ownN ? ownZ[T[m].own0 + T[m].ownN - 1] : T[m].saddle;
    for (i32 m = 1; m < nn; m++) evaluate(m);
    // the overflow of the basins under the outlet, down their spill points: a basin spills into one that joined the
    // outlet's region before it (lower in the sweep), so the latest-joined go first and every basin has all its water
    // before it passes its own on
    {
        i32 *roots0 = malloc(nn * sizeof(i32)), nr0 = 0;
        for (i32 m = 1; m < nn; m++) if (T[m].parent == OUTLET) roots0[nr0++] = m;
        gJoin = joinAt;
        qsort(roots0, nr0, sizeof(i32), cmpJoinDesc);
        for (i32 t = 0; t < nr0; t++) {
            i32 R = roots0[t], l = spillTo[R];
            if (l <= 0 || T[R].over <= 0) continue;
            i32 top = l;
            while (T[top].parent != OUTLET) top = T[top].parent;
            if (top == R) continue;
            inject(l, T[R].over, top);
        }
        free(roots0);
    }
    // the water over each cell: the pooled ancestor's level, else the owner's own
    float *eff = malloc(nn * sizeof(float));
    eff[OUTLET] = -INFINITY;
    for (i32 m = nn - 1; m >= 1; m--) {
        i32 p = T[m].parent;
        eff[m] = (p > 0 && T[p].pooled) ? eff[p] : T[m].level;
        if (p > 0 && T[p].pooled && T[m].level > eff[m]) eff[m] = T[m].level;
    }
    i32 lakes = 0, leaves = 0;
    for (i64 c = 0; c < N; c++) {
        i32 m = owner[c];
        float L = eff[m];
        level[c] = (L > z[c]) ? L : -INFINITY;
        nodeOut[c] = m; leafOut[c] = leaf[c];
    }
    for (i32 m = 1; m < nn; m++) { if (T[m].a < 0) leaves++; if (isfinite(T[m].level)) lakes++; }
    stats[0] = nn; stats[1] = leaves; stats[2] = lakes;
    free(order); free(T); free(uf); free(cellNode); free(leaf); free(owner); free(done); free(cntOwn); free(ownZ); free(ownL); free(fill); free(eff); free(spillTo); free(joinAt);
    return 0;
}

// Flow over the water-filled surface s (ground, or the water's level): receivers by priority flood from the outlets
// (flats and lakes drain toward the outlet they were reached from; elsewhere the lowest neighbour reached before), then the runoff accumulated down them, less the
// water surfaces' loss (never below zero). q: m^3/yr through each cell.
typedef struct { float z; i32 c; i64 seq; } HItem;
static int hl(const HItem *a, const HItem *b) { return a->z < b->z || (a->z == b->z && a->seq < b->seq); }
static void hpush(HItem *h, i64 *n, HItem it) { i64 i = (*n)++; h[i] = it; while (i > 0) { i64 p = (i - 1) / 2; if (!hl(&h[i], &h[p])) break; HItem t = h[i]; h[i] = h[p]; h[p] = t; i = p; } }
static HItem hpop(HItem *h, i64 *n) { HItem r = h[0]; h[0] = h[--(*n)]; i64 i = 0; for (;;) { i64 l = 2 * i + 1, s = i; if (l < *n && hl(&h[l], &h[s])) s = l; if (l + 1 < *n && hl(&h[l + 1], &h[s])) s = l + 1; if (s == i) break; HItem t = h[i]; h[i] = h[s]; h[s] = t; i = s; } return r; }

int fsm_flow(i32 nx, i32 ny, const float *s, const uint8_t *outlet, const float *runoff, const uint8_t *wet, const float *loss,
             double area, i32 *rcv, float *q) {
    i64 N = (i64)nx * ny, hn = 0, seq = 0;
    HItem *h = malloc(N * sizeof(HItem));
    i32 *order = malloc(N * sizeof(i32));
    uint8_t *seen = calloc(N, 1);
    for (i64 c = 0; c < N; c++) { rcv[c] = -1; if (outlet[c]) { seen[c] = 1; hpush(h, &hn, (HItem){ s[c], (i32)c, seq++ }); } }
    const int dx[8] = {1, -1, 0, 0, 1, 1, -1, -1}, dy[8] = {0, 0, 1, -1, 1, -1, 1, -1};
    i64 k = 0;
    while (hn) {
        HItem it = hpop(h, &hn);
        order[k++] = it.c;
        i32 cx = it.c % nx, cy = it.c / nx;
        for (int t = 0; t < 8; t++) {
            int x = cx + dx[t], y = cy + dy[t];
            if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
            i32 qn = y * nx + x;
            if (seen[qn]) continue;
            seen[qn] = 1; rcv[qn] = it.c;
            hpush(h, &hn, (HItem){ s[qn] > it.z ? s[qn] : it.z, qn, seq++ });
        }
    }
    // Receivers: the lowest neighbour on the surface among those the flood reached first (ties: the earliest). The
    // flood's own parent (the neighbour that reached a cell) routed a river on a closed lake's rim along the rim,
    // beside the lake a metre or two under it, for hundreds of metres (r2 lake 244, owner 2026-12-16): the rim was
    // reached from downstream before the lake was. Any neighbour reached earlier keeps the receivers acyclic; on a
    // lake's level (all equal) the earliest is the one toward its outlet, as before.
    i32 *pos = malloc(N * sizeof(i32));
    for (i64 o = 0; o < k; o++) pos[order[o]] = (i32)o;
    for (i64 o = 0; o < k; o++) {
        i32 c = order[o];
        if (rcv[c] < 0) continue;
        i32 cx = c % nx, cy = c / nx, best = rcv[c];
        for (int t = 0; t < 8; t++) {
            int x = cx + dx[t], y = cy + dy[t];
            if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
            i32 qn = y * nx + x;
            if (pos[qn] >= o) continue;
            if (s[qn] < s[best] || (s[qn] == s[best] && pos[qn] < pos[best])) best = qn;
        }
        rcv[c] = best;
    }
    free(pos);
    // A closed hollow keeps its water: a cell whose receiver stands over its surface (a lake below its sill, held
    // there by its loss, or a dry pit) is a sink. The flood gave every cell a way out, over the rim of a lake the solve
    // had not filled, and a river ran from it up into a lake metres higher (r2 lake 2394 at -47.4 m into 173 at
    // -43.2 m). A full lake's level is its sill's height, so it still spills there.
    for (i64 c = 0; c < N; c++) if (rcv[c] >= 0 && s[rcv[c]] > s[c] + 0.01f) rcv[c] = -1;
    for (i64 c = 0; c < N; c++) q[c] = runoff[c] - (wet[c] && loss[c] > 0 ? (float)(loss[c] * area) : 0.0f);
    for (i64 o = k - 1; o >= 0; o--) {
        i32 c = order[o];
        if (q[c] < 0) q[c] = 0;
        if (rcv[c] >= 0) q[rcv[c]] += q[c];
    }
    free(h); free(order); free(seen);
    return (int)k;
}
