// lemcore.c — native core of the erosion oracle.
//
// Every routine works on a generic graph: n nodes, CSR adjacency (off[n+1], nbr[nnz]) with per-edge
// distance (m) and contour length (m), per-node area (m^2) and a status byte (0 free, 1 fixed base level).
// The same code therefore runs the whole cube-sphere planet (cross-face neighbours) and planar tiles.
//
// Processes (all implicit or order-based, so unconditionally stable):
//   lem_flood        priority-flood from the fixed nodes: filled surface, pop order (stack), flood parent
//   lem_receivers    multiple-flow receivers on the filled surface, lakes drain along the flood tree
//   lem_accumulate   discharge accumulation with per-node losses (lake evaporation)
//   lem_lakes        lake labels (connected depression sets) and their roots (exit nodes)
//   lem_spl_sed      implicit stream-power incision with sediment transport and deposition (Yuan et al. 2019,
//                    multiple flow), lakes trap sediment and fill from their inlets (deltas)
//   lem_threshold    threshold hillslopes: no slope above a critical gradient, debris handed to the rivers
//   lem_helmholtz    implicit diffusion / screened-Poisson low-pass, conjugate gradient, Dirichlet on fixed nodes
//   lem_noise3       world-anchored 3D gradient noise
//   lem_ice_step     glacier ice: shallow-ice flow with sliding, implicit step with Picard passes, CG on the ice
//   lem_ice_debris   debris carried by the ice and dropped where it melts (till, moraines)
//   lem_ice_plastic  plastic ice surface over an extent (Nye), Dijkstra front from the margin
//   lem_ice_balance  balance flux of the ice down its surface: through-flux, out-flux per slot
//   lem_dilate       a mask grown by neighbour rings
//
// Build: see build.sh. No global state; all routines are re-entrant.

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#ifdef _OPENMP
#include <omp.h>
#endif

typedef int64_t i64;
typedef int32_t i32;
typedef uint8_t u8;

// ------------------------------------------------------------------------------------------------
// Binary heap keyed by (key, seq). seq is the push counter, so ties pop first-in first-out and the
// flood is deterministic and breadth-first across flats.
typedef struct { double key; i64 seq; i32 idx; } HItem;

static inline int hless(const HItem *a, const HItem *b) {
    return a->key < b->key || (a->key == b->key && a->seq < b->seq);
}
static void hpush(HItem *hp, i64 *size, HItem it) {
    i64 c = (*size)++;
    while (c > 0) {
        i64 p = (c - 1) >> 1;
        if (!hless(&it, &hp[p])) break;
        hp[c] = hp[p];
        c = p;
    }
    hp[c] = it;
}
static HItem hpop(HItem *hp, i64 *size) {
    HItem top = hp[0];
    HItem last = hp[--(*size)];
    i64 c = 0, n = *size;
    for (;;) {
        i64 l = 2 * c + 1;
        if (l >= n) break;
        i64 r = l + 1, m = l;
        if (r < n && hless(&hp[r], &hp[l])) m = r;
        if (!hless(&hp[m], &last)) break;
        hp[c] = hp[m];
        c = m;
    }
    if (n > 0) hp[c] = last;
    return top;
}

// ------------------------------------------------------------------------------------------------
// Priority flood. Fixed nodes (status 1) seed the queue at their own height. Every free node gets
// hf = max(h, hf of the node that reached it). Nodes never reached from a fixed node (closed tiles)
// are seeded from their lowest member as an internal sink. Returns the number of internal sinks.
//   hf[n]      filled height (lake surface where h < hf)
//   stack[n]   nodes in pop order: receivers always precede donors
//   order[n]   inverse of stack
//   parent[n]  node that reached this one (-1 for seeds)
i32 lem_flood(i32 n, const i64 *off, const i32 *nbr, const double *h, const u8 *status,
              double *hf, i32 *stack, i32 *order, i32 *parent) {
    HItem *hp = (HItem *)malloc(sizeof(HItem) * (size_t)(n > 0 ? n : 1));
    u8 *seen = (u8 *)calloc((size_t)n, 1);
    i64 size = 0, seq = 0;
    i32 k = 0, sinks = 0;
    for (i32 i = 0; i < n; i++) {
        parent[i] = -1;
        if (status[i] == 1) {
            seen[i] = 1;
            hf[i] = h[i];
            HItem it = { h[i], seq++, i };
            hpush(hp, &size, it);
        }
    }
    i32 scan = 0;
    for (;;) {
        while (size > 0) {
            HItem it = hpop(hp, &size);
            i32 i = it.idx;
            stack[k] = i;
            order[i] = k++;
            for (i64 s = off[i]; s < off[i + 1]; s++) {
                i32 j = nbr[s];
                if (seen[j]) continue;
                seen[j] = 1;
                hf[j] = h[j] > hf[i] ? h[j] : hf[i];
                parent[j] = i;
                HItem jt = { hf[j], seq++, j };
                hpush(hp, &size, jt);
            }
        }
        if (k >= n) break;
        // Unreached component: seed its lowest node as an internal sink.
        i32 best = -1;
        for (i32 i = scan; i < n; i++) {
            if (!seen[i]) { scan = i; break; }
        }
        // find the lowest unseen node in the whole remainder (rare path)
        for (i32 i = scan; i < n; i++) {
            if (!seen[i] && (best < 0 || h[i] < h[best])) best = i;
        }
        if (best < 0) break;
        seen[best] = 1;
        hf[best] = h[best];
        HItem it = { h[best], seq++, best };
        hpush(hp, &size, it);
        sinks++;
    }
    free(hp);
    free(seen);
    return sinks;
}

// ------------------------------------------------------------------------------------------------
// D-infinity (Tarboton 1997) on an arbitrary neighbour ring. Slots of a row are sorted by angle around the
// node, (ex, ey) is the neighbour's offset in the node's tangent plane (m). Each pair of consecutive slots is
// a triangular facet; the steepest facet gives a continuous flow direction, split between its two corners in
// proportion to angle. Only valid receivers (popped earlier, strictly lower) may receive flow. Returns the
// steepest slope found (or -1 if no valid receiver), writes at most two weights.
static double dinf_node(i32 i, i64 s0, i64 s1, const i32 *nbr, const float *dist, const float *ex,
                        const float *ey, const double *hf, const i32 *order, float *wgt) {
    i64 deg = s1 - s0;
    double best = -1.0;
    i64 b1 = -1, b2 = -1;
    double w1 = 0.0;
    for (i64 k = 0; k < deg; k++) {
        i64 sa = s0 + k, sb = s0 + (k + 1) % deg;
        i32 ja = nbr[sa], jb = nbr[sb];
        int va = order[ja] < order[i] && hf[ja] < hf[i];
        int vb = order[jb] < order[i] && hf[jb] < hf[i];
        double da = hf[i] - hf[ja], db = hf[i] - hf[jb];
        // edge candidates
        if (va) {
            double sl = da / (double)dist[sa];
            if (sl > best) { best = sl; b1 = sa; b2 = -1; w1 = 1.0; }
        }
        if (vb) {
            double sl = db / (double)dist[sb];
            if (sl > best) { best = sl; b1 = sb; b2 = -1; w1 = 1.0; }
        }
        if (!(va && vb)) continue;
        // facet plane: g . e_a = -da, g . e_b = -db
        double ax = ex[sa], ay = ey[sa], bx = ex[sb], by = ey[sb];
        double det = ax * by - ay * bx;
        if (fabs(det) < 1e-12) continue;
        double gx = (-da * by + db * ay) / det;
        double gy = (-db * ax + da * bx) / det;
        // downslope direction -g = alpha e_a + beta e_b
        double fx = -gx, fy = -gy;
        double alpha = (fx * by - fy * bx) / det;
        double beta = (ax * fy - ay * fx) / det;
        if (alpha <= 0.0 || beta <= 0.0) continue;
        double sl = sqrt(gx * gx + gy * gy);
        if (sl > best) {
            double ang_ab = atan2(fabs(det), ax * bx + ay * by);
            double ang_af = atan2(fabs(ax * fy - ay * fx), ax * fx + ay * fy);
            double pa = 1.0 - ang_af / ang_ab;
            if (pa < 0.0) pa = 0.0;
            if (pa > 1.0) pa = 1.0;
            best = sl; b1 = sa; b2 = sb; w1 = pa;
        }
    }
    if (b1 < 0) return -1.0;
    if (b2 < 0) { wgt[b1] = 1.0f; }
    else { wgt[b1] = (float)w1; wgt[b2] = (float)(1.0 - w1); }
    return best;
}

// Receivers. For each free node, the edge weights wgt[s] (s = slot in the CSR row) sum to one.
//   * Lake nodes (h < hf - eps) drain to their flood parent (single receiver, towards the outlet).
//   * Other nodes drain to neighbours that popped earlier with strictly lower hf:
//       pexp[i] < 0       D-infinity (needs ex, ey and angle-sorted rows)
//       0 <= pexp < 40    multiple flow, weights ~ slope^p * contour length
//       pexp >= 40        steepest neighbour only
//   * Flat nodes with no lower neighbour drain to their flood parent.
// srcv[i] is the dominant (largest weight) receiver, -1 for fixed nodes and internal sinks.
void lem_receivers(i32 n, const i64 *off, const i32 *nbr, const float *dist, const float *clen,
                   const float *ex, const float *ey,
                   const double *h, const double *hf, const i32 *order, const i32 *parent, const u8 *status,
                   const float *pexp, double lake_eps, float *wgt, i32 *srcv, u8 *lake) {
#pragma omp parallel for schedule(dynamic, 4096)
    for (i32 i = 0; i < n; i++) {
        i64 s0 = off[i], s1 = off[i + 1];
        for (i64 s = s0; s < s1; s++) wgt[s] = 0.0f;
        srcv[i] = -1;
        lake[i] = 0;
        if (status[i] == 1) continue;
        i32 par = parent[i];
        if (h[i] < hf[i] - lake_eps) {
            lake[i] = 1;
            if (par >= 0) {
                for (i64 s = s0; s < s1; s++) if (nbr[s] == par) { wgt[s] = 1.0f; break; }
                srcv[i] = par;
            }
            continue;
        }
        double p = pexp[i];
        if (p < 0.0 && ex) {
            double sl = dinf_node(i, s0, s1, nbr, dist, ex, ey, hf, order, wgt);
            if (sl < 0.0) {
                if (par >= 0) {
                    for (i64 s = s0; s < s1; s++) if (nbr[s] == par) { wgt[s] = 1.0f; break; }
                    srcv[i] = par;
                }
            } else {
                float bw = -1.0f;
                for (i64 s = s0; s < s1; s++) if (wgt[s] > bw) { bw = wgt[s]; srcv[i] = nbr[s]; }
            }
            continue;
        }
        if (p < 0.0) p = 50.0;
        double best = -1.0, total = 0.0;
        i64 bs = -1;
        for (i64 s = s0; s < s1; s++) {
            i32 j = nbr[s];
            if (order[j] >= order[i] || !(hf[j] < hf[i])) continue;
            double sl = (hf[i] - hf[j]) / (double)dist[s];
            if (sl > best) { best = sl; bs = s; }
            if (p < 40.0) {
                double w = pow(sl, p) * (double)clen[s];
                wgt[s] = (float)w;
                total += w;
            }
        }
        if (bs < 0) {
            if (par >= 0) {
                for (i64 s = s0; s < s1; s++) if (nbr[s] == par) { wgt[s] = 1.0f; break; }
                srcv[i] = par;
            }
            continue;
        }
        if (p >= 40.0 || !(total > 0.0)) {
            for (i64 s = s0; s < s1; s++) wgt[s] = 0.0f;
            wgt[bs] = 1.0f;
        } else {
            double inv = 1.0 / total;
            for (i64 s = s0; s < s1; s++) if (wgt[s] > 0.0f) wgt[s] = (float)(wgt[s] * inv);
        }
        srcv[i] = nbr[bs];
    }
}

// ------------------------------------------------------------------------------------------------
// Accumulation down the receiver graph: out[i] = src[i] + sum over donors of their outflow.
// loss[i] (may be NULL) is removed from the node's total before it is passed on (clamped at zero):
// used for lake evaporation at the lake root, which makes terminal lakes.
void lem_accumulate(i32 n, const i32 *stack, const i64 *off, const i32 *nbr, const float *wgt,
                    const double *src, const double *loss, double *out) {
    memcpy(out, src, sizeof(double) * (size_t)n);
    for (i32 k = n - 1; k >= 0; k--) {
        i32 i = stack[k];
        double q = out[i];
        if (loss) {
            q -= loss[i];
            if (q < 0.0) q = 0.0;
        }
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            float w = wgt[s];
            if (w > 0.0f) out[nbr[s]] += q * (double)w;
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Downstream propagation of a label: out[i] = init[i] where init[i] >= 0, otherwise out[rcv[i]]
// (or `none` if the node has no receiver). Receivers precede donors in the stack.
void lem_propagate(i32 n, const i32 *stack, const i32 *rcv, const i32 *init, i32 none, i32 *out) {
    for (i32 k = 0; k < n; k++) {
        i32 i = stack[k];
        if (init[i] >= 0) out[i] = init[i];
        else out[i] = rcv[i] >= 0 ? out[rcv[i]] : none;
    }
}

// ------------------------------------------------------------------------------------------------
// Lake labels. A lake is a set of lake nodes joined through flood parents. label[i] = lake id or -1.
// root[id] is the lake node that drains out of the lake (its parent is not a lake node).
// Returns the number of lakes.
i32 lem_lakes(i32 n, const i32 *stack, const i32 *parent, const u8 *lake, i32 *label, i32 *root) {
    i32 nl = 0;
    for (i32 k = 0; k < n; k++) {
        i32 i = stack[k];
        label[i] = -1;
        if (!lake[i]) continue;
        i32 p = parent[i];
        if (p >= 0 && lake[p]) {
            label[i] = label[p];
        } else {
            label[i] = nl;
            root[nl] = i;
            nl++;
        }
    }
    return nl;
}

// ------------------------------------------------------------------------------------------------
// Implicit stream power with sediment deposition (Yuan et al. 2019, JGR Earth Surface 124), extended to
// multiple-flow receivers and lakes. Per free land node:
//   (h' - h)/dt = -kq_i * sum_k w_k (h' - b_k)/d_k + D_i,   kq = K * Aeff^m  (n = 1)
//   D_i = G_i * Qs_out_i / Aeff_i (G per node),   Qs_out = Qs_in + src + a (E - D)
// b_k is the receiver's new height, or its lake level when it is a lake node: rivers grade to the
// lake surface, not the lake floor. A receiver at or above the node does not erode it.
// Lake nodes do not erode. Incoming sediment fills them up to the lake level; the rest passes on along
// the flood tree, so deltas build out from the inlets. Sediment reaching a fixed node leaves the domain.
// Gauss-Seidel iterations couple the sediment pass (upstream to downstream) with the height solve
// (downstream to upstream).
//   h        in: start heights; out: new heights
//   kq       K * Aeff^m per node (yr^-1 m^(1-2m) * m^2m -> m/yr per unit slope)
//   aeff     effective drainage area Q / p_ref (m^2); deposition denominator
//   src      extra sediment supply per node (m^3/yr), e.g. landslide debris; may be NULL
//   qs_out   sediment flux leaving each node (m^3/yr)
//   dep      deposition rate per node (m/yr)
//   exported total sediment volume (m^3) delivered to fixed nodes during this step
typedef struct { double h; i32 idx; } HIdx;
static int hidx_cmp(const void *a, const void *b) {
    const HIdx *x = (const HIdx *)a, *y = (const HIdx *)b;
    if (x->h < y->h) return -1;
    if (x->h > y->h) return 1;
    return (x->idx > y->idx) - (x->idx < y->idx);
}

void lem_spl_sed(i32 n, const i32 *stack, const i64 *off, const i32 *nbr, const float *wgt, const float *dist,
                 const double *hf, const u8 *status, const u8 *lake, const i32 *label, i32 nl,
                 const double *kq, const double *area,
                 const double *aeff, const double *src, const double *G, double dt, i32 iters,
                 double *h, double *qs_out, double *dep, double *exported) {
    double *h0 = (double *)malloc(sizeof(double) * (size_t)n);
    double *qin = (double *)malloc(sizeof(double) * (size_t)n);
    memcpy(h0, h, sizeof(double) * (size_t)n);
    memset(dep, 0, sizeof(double) * (size_t)n);
    // lake members, sorted by floor height (sediment reaching a lake settles from the bottom up)
    i64 *loff = (i64 *)calloc((size_t)nl + 1, sizeof(i64));
    HIdx *mem = NULL;
    double *budget = (double *)calloc((size_t)nl + 1, sizeof(double));
    if (nl > 0) {
        for (i32 i = 0; i < n; i++) if (lake[i] && label[i] >= 0) loff[label[i] + 1]++;
        for (i32 l = 0; l < nl; l++) loff[l + 1] += loff[l];
        mem = (HIdx *)malloc(sizeof(HIdx) * ((size_t)loff[nl] + 1));
        i64 *fillp = (i64 *)malloc(sizeof(i64) * ((size_t)nl + 1));
        memcpy(fillp, loff, sizeof(i64) * (size_t)nl);
        for (i32 i = 0; i < n; i++) if (lake[i] && label[i] >= 0) {
            HIdx m = {h0[i], i};
            mem[fillp[label[i]]++] = m;
        }
        free(fillp);
        for (i32 l = 0; l < nl; l++) qsort(mem + loff[l], (size_t)(loff[l + 1] - loff[l]), sizeof(HIdx), hidx_cmp);
    }
    double exp_total = 0.0;
    if (iters < 1) iters = 1;
    for (i32 it = 0; it < iters; it++) {
        // ---- sediment pass, upstream to downstream (uses current height estimate for erosion) ----
        memset(qin, 0, sizeof(double) * (size_t)n);
        if (nl > 0) memset(budget, 0, sizeof(double) * (size_t)nl);
        exp_total = 0.0;
        for (i32 k = n - 1; k >= 0; k--) {
            i32 i = stack[k];
            double sup = qin[i] + (src ? src[i] : 0.0);
            if (status[i] == 1) {
                exp_total += sup * dt;
                qs_out[i] = 0.0;
                dep[i] = 0.0;
                continue;
            }
            double out;
            if (lake[i] && label[i] >= 0) {
                // collect into the lake; the root (visited after all its members) fills the lake bottom-up to a
                // level surface and passes on what does not fit
                i32 l = label[i];
                budget[l] += sup * dt;
                dep[i] = 0.0;
                out = 0.0;
                i64 a0 = loff[l], a1 = loff[l + 1];
                if (a1 > a0) {
                    // is i the root? its flood receiver (the only positive weight) is not a member of this lake
                    i32 rcv = -1;
                    for (i64 s = off[i]; s < off[i + 1]; s++) if (wgt[s] > 0.0f) { rcv = nbr[s]; break; }
                    if (rcv < 0 || !lake[rcv] || label[rcv] != l) {
                        double vol = budget[l];
                        double top = hf[i];
                        double A = 0.0, S = 0.0, cap = 0.0, L = top;
                        for (i64 q = a0; q < a1; q++) {
                            double hq = mem[q].h < top ? mem[q].h : top;
                            cap += (top - hq) * area[mem[q].idx];
                        }
                        if (vol >= cap) {
                            L = top;
                            out = (vol - cap) / dt;
                        } else {
                            L = mem[a0].h;
                            for (i64 q = a0; q < a1; q++) {
                                A += area[mem[q].idx];
                                S += area[mem[q].idx] * mem[q].h;
                                double Lq = (vol + S) / A;
                                double nxt = (q + 1 < a1) ? mem[q + 1].h : top;
                                if (Lq <= nxt || q + 1 == a1) { L = Lq < top ? Lq : top; break; }
                            }
                        }
                        for (i64 q = a0; q < a1; q++) {
                            i32 m = mem[q].idx;
                            double d = L - h0[m];
                            dep[m] = d > 0.0 ? d / dt : 0.0;
                        }
                    }
                }
            } else if (lake[i]) {
                out = sup;
                dep[i] = 0.0;
            } else {
                // erosion rate from the current estimate h (implicit slope)
                double e = 0.0;
                if (kq[i] > 0.0) {
                    double hi = h[i];
                    for (i64 s = off[i]; s < off[i + 1]; s++) {
                        float w = wgt[s];
                        if (w <= 0.0f) continue;
                        i32 j = nbr[s];
                        double b = h[j];
                        if (lake[j] && hf[j] > b) b = hf[j];
                        if (b < hi) e += (double)w * (hi - b) / (double)dist[s];
                    }
                    e *= kq[i];
                }
                double a = area[i];
                double d = 0.0;
                if (G[i] > 0.0) {
                    d = G[i] * (sup + a * e) / (aeff[i] + G[i] * a);
                }
                dep[i] = d;
                out = sup + a * (e - d);
                if (out < 0.0) out = 0.0;
            }
            qs_out[i] = out;
            for (i64 s = off[i]; s < off[i + 1]; s++) {
                float w = wgt[s];
                if (w > 0.0f) qin[nbr[s]] += out * (double)w;
            }
        }
        // ---- height solve, downstream to upstream ----
        for (i32 k = 0; k < n; k++) {
            i32 i = stack[k];
            if (status[i] == 1) { h[i] = h0[i]; continue; }
            double base = h0[i] + dt * dep[i];
            if (lake[i]) { h[i] = base; continue; }
            double f = dt * kq[i];
            if (!(f > 0.0)) { h[i] = base; continue; }
            double num = base, den = 1.0;
            for (i64 s = off[i]; s < off[i + 1]; s++) {
                float w = wgt[s];
                if (w <= 0.0f) continue;
                i32 j = nbr[s];
                double b = h[j];
                if (lake[j] && hf[j] > b) b = hf[j];
                if (b >= base) continue;
                double c = f * (double)w / (double)dist[s];
                num += c * b;
                den += c;
            }
            h[i] = num / den;
        }
    }
    *exported = exp_total;
    free(h0);
    free(qin);
    free(loff);
    free(mem);
    free(budget);
}

// ------------------------------------------------------------------------------------------------
// Threshold hillslopes: the surface is limited to a maximum gradient Sc in every direction, under lakes too
// (subaqueous walls fail as well). The limit surface is the viscosity solution of
//   u = min(h, u_eik),  |grad u_eik| = Sc
// computed by fast marching from low to high: each node takes the smaller of its own height and the eikonal
// update from accepted neighbours, through edges and through the triangles formed by angle-adjacent neighbours
// (ex, ey: edge offsets in the node's tangent plane). Triangle updates make the slopes Euclidean (no octagonal
// cones, no streaks from the jittered metric). Fixed nodes keep their height and limit their neighbours.
// The removed volume (m^3) is returned per node so the caller can hand it to the rivers as debris.
// Deterministic: one heap, FIFO ties. stack/order/lake are unused, kept for the ABI.
static double eik_tri(double ax, double ay, double ua, double bx, double by, double ub, double F) {
    // u at the origin such that the plane through (a, ua), (b, ub), (0, u) has gradient F, upwind inside the
    // angle (a, b). Returns +inf when not admissible.
    double det = ax * by - ay * bx;
    if (fabs(det) < 1e-9 * (ax * ax + ay * ay + bx * bx + by * by)) return INFINITY;
    // g = M^-1 (ua - u, ub - u), M rows a, b. M^-1 = [[by, -ay], [-bx, ax]] / det
    double g0x = (by * ua - ay * ub) / det, g0y = (-bx * ua + ax * ub) / det;
    double g1x = (-by + ay) / det, g1y = (bx - ax) / det;
    double A = g1x * g1x + g1y * g1y;
    double B = 2.0 * (g0x * g1x + g0y * g1y);
    double C = g0x * g0x + g0y * g0y - F * F;
    double disc = B * B - 4.0 * A * C;
    if (A <= 0.0 || disc < 0.0) return INFINITY;
    double u = (-B + sqrt(disc)) / (2.0 * A);
    if (u < ua || u < ub) return INFINITY;
    double gx = g0x + u * g1x, gy = g0y + u * g1y;
    // the value decreases towards -g; upwind means -g = alpha a + beta b with alpha, beta >= 0
    double fx = -gx, fy = -gy;
    double alpha = (fx * by - fy * bx) / det;
    double beta = (ax * fy - ay * fx) / det;
    if (alpha < 0.0 || beta < 0.0) return INFINITY;
    return u;
}

void lem_threshold(i32 n, const i32 *stack, const i32 *order, const i64 *off, const i32 *nbr, const float *dist,
                   const float *ex, const float *ey,
                   const double *sc_node, const u8 *status, const u8 *lake, const double *area,
                   double *h, double *removed) {
    (void)stack; (void)order; (void)lake;
    double *hn = (double *)malloc(sizeof(double) * (size_t)n);
    u8 *done = (u8 *)calloc((size_t)n, 1);
    i64 cap = (i64)n + 16;
    HItem *hp = (HItem *)malloc(sizeof(HItem) * (size_t)cap);
    i64 hs = 0, seq = 0;
    for (i32 i = 0; i < n; i++) {
        hn[i] = h[i];
        HItem it = {h[i], seq++, i};
        hpush(hp, &hs, it);
    }
    while (hs > 0) {
        HItem it = hpop(hp, &hs);
        i32 i = it.idx;
        if (done[i] || it.key > hn[i]) continue;
        done[i] = 1;
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            i32 j = nbr[s];
            if (done[j] || status[j] == 1) continue;
            double best = hn[j];
            double sc = 0.5 * (sc_node[i] + sc_node[j]);
            double cand = hn[i] + sc * (double)dist[s];
            if (cand < best) best = cand;
            if (ex) {
                // triangles (j, i, m) with m angle-adjacent to i around j and already accepted
                i64 r0 = off[j], r1 = off[j + 1], deg = r1 - r0, sji = -1;
                for (i64 q = r0; q < r1; q++) if (nbr[q] == i) { sji = q; break; }
                if (sji >= 0 && deg >= 3) {
                    for (int side = -1; side <= 1; side += 2) {
                        i64 sjm = r0 + ((sji - r0 + side + deg) % deg);
                        i32 m = nbr[sjm];
                        if (!done[m]) continue;
                        double u = eik_tri(ex[sji], ey[sji], hn[i], ex[sjm], ey[sjm], hn[m], sc_node[j]);
                        if (u < best) best = u;
                    }
                }
            }
            if (best < hn[j]) {
                hn[j] = best;
                if (hs >= cap) {
                    cap *= 2;
                    hp = (HItem *)realloc(hp, sizeof(HItem) * (size_t)cap);
                }
                HItem jt = {best, seq++, j};
                hpush(hp, &hs, jt);
            }
        }
    }
    for (i32 i = 0; i < n; i++) {
        double d = h[i] - hn[i];
        removed[i] = d > 0.0 ? d * area[i] : 0.0;
        h[i] = hn[i];
    }
    free(hn);
    free(done);
    free(hp);
}

// ------------------------------------------------------------------------------------------------
// Implicit diffusion / screened Poisson, solved with Jacobi-preconditioned conjugate gradient:
//   a_i x_i + tau * sum_j c_ij k_ij (x_i - x_j) = a_i f_i     for free nodes
//   x_i = f_i                                                  for fixed nodes (Dirichlet)
// cond[s] is the edge conductance (contour length / distance; 0 for edges that do not diffuse), k_ij the
// mean of the node coefficients kn. With kn = D (m^2/yr) and tau = dt this is one implicit diffusion step;
// with kn = 1 and tau = sigma^2 it is a low-pass filter of scale sigma. Returns the iterations used.
// Deterministic dot product: fixed blocks summed in a fixed order, so results do not depend on the
// number of threads.
#define DOT_BLOCK 65536
static double dotp(i32 n, const double *a, const double *b) {
    i32 nb = (n + DOT_BLOCK - 1) / DOT_BLOCK;
    double *part = (double *)malloc(sizeof(double) * (size_t)(nb > 0 ? nb : 1));
#pragma omp parallel for schedule(static)
    for (i32 bk = 0; bk < nb; bk++) {
        i32 i0 = bk * DOT_BLOCK, i1 = i0 + DOT_BLOCK < n ? i0 + DOT_BLOCK : n;
        double s = 0.0;
        for (i32 i = i0; i < i1; i++) s += a[i] * b[i];
        part[bk] = s;
    }
    double s = 0.0;
    for (i32 bk = 0; bk < nb; bk++) s += part[bk];
    free(part);
    return s;
}

static void hmatvec(i32 n, const i64 *off, const i32 *nbr, const float *cond, const double *area,
                    const double *kn, const u8 *fixed, double tau, const double *x, double *y) {
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) {
        if (fixed[i]) { y[i] = x[i]; continue; }
        double acc = area[i] * x[i];
        double ki = kn[i];
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            float c = cond[s];
            if (c <= 0.0f) continue;
            i32 j = nbr[s];
            double k = tau * (double)c * 0.5 * (ki + kn[j]);
            acc += k * x[i];
            if (!fixed[j]) acc -= k * x[j];
        }
        y[i] = acc;
    }
}

i32 lem_helmholtz(i32 n, const i64 *off, const i32 *nbr, const float *cond, const double *area,
                  const double *kn, const u8 *fixed, double tau, const double *f, double *x,
                  i32 maxit, double tol) {
    double *r = (double *)malloc(sizeof(double) * (size_t)n);
    double *z = (double *)malloc(sizeof(double) * (size_t)n);
    double *p = (double *)malloc(sizeof(double) * (size_t)n);
    double *q = (double *)malloc(sizeof(double) * (size_t)n);
    double *dinv = (double *)malloc(sizeof(double) * (size_t)n);
    // right-hand side: a f for free nodes, plus contributions of fixed neighbours; f for fixed nodes
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) {
        if (fixed[i]) { r[i] = f[i]; dinv[i] = 1.0; continue; }
        double b = area[i] * f[i];
        double diag = area[i];
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            float c = cond[s];
            if (c <= 0.0f) continue;
            i32 j = nbr[s];
            double k = tau * (double)c * 0.5 * (kn[i] + kn[j]);
            diag += k;
            if (fixed[j]) b += k * f[j];
        }
        r[i] = b;
        dinv[i] = 1.0 / diag;
    }
    // x0 = f ; r = b - A x0
    memcpy(x, f, sizeof(double) * (size_t)n);
    hmatvec(n, off, nbr, cond, area, kn, fixed, tau, x, q);
    double bnorm = sqrt(dotp(n, r, r));
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) r[i] -= q[i];
    if (bnorm == 0.0) bnorm = 1.0;
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) { z[i] = r[i] * dinv[i]; p[i] = z[i]; }
    double rz = dotp(n, r, z);
    i32 it = 0;
    for (; it < maxit; it++) {
        double rn = sqrt(dotp(n, r, r));
        if (rn <= tol * bnorm) break;
        hmatvec(n, off, nbr, cond, area, kn, fixed, tau, p, q);
        double pq = dotp(n, p, q);
        if (pq == 0.0) break;
        double alpha = rz / pq;
#pragma omp parallel for schedule(static)
        for (i32 i = 0; i < n; i++) {
            x[i] += alpha * p[i];
            r[i] -= alpha * q[i];
            z[i] = r[i] * dinv[i];
        }
        double rz2 = dotp(n, r, z);
        double beta = rz2 / rz;
        rz = rz2;
#pragma omp parallel for schedule(static)
        for (i32 i = 0; i < n; i++) p[i] = z[i] + beta * p[i];
    }
    free(r); free(z); free(p); free(q); free(dinv);
    return it;
}

// ------------------------------------------------------------------------------------------------
// World-anchored 3D gradient noise (Perlin, improved fade), fractal sum of `octaves` with lacunarity 2
// and gain `gain`. Positions in metres; `freq` in cycles per metre. Output roughly in [-1, 1].
static inline uint32_t hash3(int32_t x, int32_t y, int32_t z, uint32_t seed) {
    uint32_t h = seed * 0x9E3779B1u;
    h ^= (uint32_t)x * 0x85EBCA6Bu; h = (h << 13) | (h >> 19); h *= 0xC2B2AE35u;
    h ^= (uint32_t)y * 0x27D4EB2Fu; h = (h << 15) | (h >> 17); h *= 0x165667B1u;
    h ^= (uint32_t)z * 0xD3A2646Cu; h = (h << 11) | (h >> 21); h *= 0xFD7046C5u;
    h ^= h >> 15; h *= 0x2C1B3C6Du; h ^= h >> 12; h *= 0x297A2D39u; h ^= h >> 15;
    return h;
}
static inline double gradd(uint32_t hsh, double x, double y, double z) {
    switch (hsh & 15u) {
        case 0: return x + y; case 1: return -x + y; case 2: return x - y; case 3: return -x - y;
        case 4: return x + z; case 5: return -x + z; case 6: return x - z; case 7: return -x - z;
        case 8: return y + z; case 9: return -y + z; case 10: return y - z; case 11: return -y - z;
        case 12: return x + y; case 13: return -y + z; case 14: return -x + y; default: return -y - z;
    }
}
static inline double fade(double t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
static double perlin3(double x, double y, double z, uint32_t seed) {
    double fx = floor(x), fy = floor(y), fz = floor(z);
    int32_t X = (int32_t)fx, Y = (int32_t)fy, Z = (int32_t)fz;
    double xf = x - fx, yf = y - fy, zf = z - fz;
    double u = fade(xf), v = fade(yf), w = fade(zf);
    double n000 = gradd(hash3(X, Y, Z, seed), xf, yf, zf);
    double n100 = gradd(hash3(X + 1, Y, Z, seed), xf - 1, yf, zf);
    double n010 = gradd(hash3(X, Y + 1, Z, seed), xf, yf - 1, zf);
    double n110 = gradd(hash3(X + 1, Y + 1, Z, seed), xf - 1, yf - 1, zf);
    double n001 = gradd(hash3(X, Y, Z + 1, seed), xf, yf, zf - 1);
    double n101 = gradd(hash3(X + 1, Y, Z + 1, seed), xf - 1, yf, zf - 1);
    double n011 = gradd(hash3(X, Y + 1, Z + 1, seed), xf, yf - 1, zf - 1);
    double n111 = gradd(hash3(X + 1, Y + 1, Z + 1, seed), xf - 1, yf - 1, zf - 1);
    double x00 = n000 + u * (n100 - n000), x10 = n010 + u * (n110 - n010);
    double x01 = n001 + u * (n101 - n001), x11 = n011 + u * (n111 - n011);
    double y0 = x00 + v * (x10 - x00), y1 = x01 + v * (x11 - x01);
    return y0 + w * (y1 - y0);
}
void lem_noise3(i32 n, const double *xyz, double freq, i32 octaves, double gain, uint32_t seed, double *out) {
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) {
        double x = xyz[3 * i] * freq, y = xyz[3 * i + 1] * freq, z = xyz[3 * i + 2] * freq;
        double amp = 1.0, sum = 0.0, norm = 0.0;
        for (i32 o = 0; o < octaves; o++) {
            sum += amp * perlin3(x, y, z, seed + (uint32_t)o * 1013u);
            norm += amp;
            amp *= gain;
            x *= 2.0; y *= 2.0; z *= 2.0;
            // rotate the lattice between octaves to avoid axis alignment
            double tx = 0.8 * x - 0.6 * z, tz = 0.6 * x + 0.8 * z;
            x = tx; z = tz;
        }
        out[i] = sum / norm;
    }
}

i32 lem_num_threads(void) {
#ifdef _OPENMP
    return omp_get_max_threads();
#else
    return 1;
#endif
}

// ------------------------------------------------------------------------------------------------
// Glacier ice: shallow-ice flow (internal deformation + basal sliding) on the graph, one backward-Euler step with
// Picard iterations; debris carried by the ice.
//
// Flux across a cardinal edge i->j (m^3/yr):  q_ij = k_ij (s_i - s_j),  s = b + H,
//   k_ij = cond_ij D_e,   D_e = YEAR (rho g)^3 (fd_up H_e^5 + fs_up H_e^3) S_e^2            (m^2/yr)
// fd = 2 A E / (n + 2) for Glen's n = 3 (Pa^-3 s^-1); fs the Budd sliding coefficient (Pa^-3 m^2 s^-1; 0 where the
// bed is frozen): u_def = fd (rho g H S)^3 H (depth mean), u_slide = fs (rho g H S)^3 / H. Both are the upstream
// node's (higher s). H_e = min(mean(H_i, H_j), H_up): a node without ice gives none, so ice does not leak through
// rock steps (mass is conserved over a steep bed, cf. Jarosch et al. 2013), and ice entering a trough is not
// over-counted. S_e^2 = ((s_i - s_j)/d)^2 + the mean squared cross-edge slope of the two nodes, so k_ij = k_ji.
// The linear system
//     (area/dt + sum_j k_ij) H_i - sum_j k_ij H_j = area (H_old/dt + M) - sum_j k_ij (b_i - b_j)
// is symmetric positive definite; Jacobi-preconditioned CG on the active set (ice, a positive balance, a fixed
// neighbour with ice, and one ring around them). Fixed nodes hold Hfix (0 at the sea: ice reaching it calves).
// After each solve H < 0 is set to 0 (more ablation than ice), and that volume is reported. The coefficients of
// each Picard pass come from the mean of the previous coefficients' thickness and the latest solution.
#define ICE_RG (910.0 * 9.81)
#define YEAR_S 31556952.0

static void node_grad(i32 n, const i64 *off, const i32 *nbr, const float *ex, const float *ey,
                      const double *s, double *gx, double *gy) {
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) {
        double sxx = 0, sxy = 0, syy = 0, bx = 0, by = 0;
        for (i64 k = off[i]; k < off[i + 1]; k++) {
            double x = ex[k], y = ey[k], d = s[nbr[k]] - s[i];
            sxx += x * x; sxy += x * y; syy += y * y; bx += x * d; by += y * d;
        }
        double det = sxx * syy - sxy * sxy;
        if (det > 1e-12 * (sxx + syy) * (sxx + syy)) {
            gx[i] = (syy * bx - sxy * by) / det;
            gy[i] = (sxx * by - sxy * bx) / det;
        } else {
            gx[i] = 0.0; gy[i] = 0.0;
        }
    }
}

static void ice_coeffs(i32 n, const i64 *off, const i32 *nbr, const float *cond, const float *dist,
                       const double *b, const double *H, const double *fd, const double *fs,
                       const double *g2, double *k, double *fnew) {
    const double rg3 = ICE_RG * ICE_RG * ICE_RG * YEAR_S;
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) {
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            k[s] = 0.0;
            fnew[s] = 1.0;
            float c = cond[s];
            if (c <= 0.0f) continue;
            i32 j = nbr[s];
            double si = b[i] + H[i], sj = b[j] + H[j];
            i32 up = (si > sj || (si == sj && i < j)) ? i : j;
            double Hm = 0.5 * (H[i] + H[j]);
            double He = Hm < H[up] ? Hm : H[up];
            if (He <= 0.0) continue;
            double se = (si - sj) / (double)dist[s];
            double se2 = se * se;
            double pi = g2[i] - se2, pj = g2[j] - se2;
            double S2 = se2 + 0.5 * ((pi > 0 ? pi : 0.0) + (pj > 0 ? pj : 0.0));
            double H2 = He * He;
            k[s] = (double)c * rg3 * (fd[up] * H2 * H2 * He + fs[up] * H2 * He) * S2;
            fnew[s] = S2 > 0.0 ? 1.0 + 2.0 * se2 / S2 : 1.0;
        }
    }
}

// Returns the CG iterations used in total; stats[0] Picard passes, stats[1] last Picard change (m, max),
// stats[2] volume set to zero (m^3), stats[3] calved flux into fixed nodes (m^3/yr), stats[4] active nodes.
i32 lem_ice_step(i32 n, const i64 *off, const i32 *nbr, const float *cond, const float *dist, const float *ex,
                 const float *ey, const double *area, const double *b, double *H, const double *M,
                 const double *fd, const double *fs, const u8 *fixed, const double *Hfix, double dt, i32 picard,
                 double picard_tol, i32 maxit, double tol, i32 newton, double relax, double *gmag, float *qslot,
                 double *qnode, double *stats) {
    i64 nnz = off[n];
    double *Hold = (double *)malloc(sizeof(double) * (size_t)n);
    double *Hc = (double *)malloc(sizeof(double) * (size_t)n);
    double *gx = (double *)malloc(sizeof(double) * (size_t)n);
    double *gy = (double *)malloc(sizeof(double) * (size_t)n);
    double *g2 = (double *)malloc(sizeof(double) * (size_t)n);
    double *sv = (double *)malloc(sizeof(double) * (size_t)n);
    double *k = (double *)malloc(sizeof(double) * (size_t)nnz);
    double *fn = (double *)malloc(sizeof(double) * (size_t)nnz);
    double *s0 = (double *)malloc(sizeof(double) * (size_t)n);
    i32 *pos = (i32 *)malloc(sizeof(i32) * (size_t)n);
    i32 *act = (i32 *)malloc(sizeof(i32) * (size_t)n);
    u8 *seed = (u8 *)malloc((size_t)n);
    memcpy(Hold, H, sizeof(double) * (size_t)n);
    for (i32 i = 0; i < n; i++) if (fixed[i]) { Hold[i] = Hfix[i]; H[i] = Hfix[i]; }
    memcpy(Hc, Hold, sizeof(double) * (size_t)n);
    i32 cg_total = 0, pass = 0;
    double change = 0.0, clipped = 0.0;
    double *x = NULL, *r = NULL, *z = NULL, *p = NULL, *q = NULL, *dinv = NULL, *rhs = NULL;
    for (pass = 0; pass < picard; pass++) {
        // coefficients at Hc
#pragma omp parallel for schedule(static)
        for (i32 i = 0; i < n; i++) sv[i] = b[i] + Hc[i];
        node_grad(n, off, nbr, ex, ey, sv, gx, gy);
#pragma omp parallel for schedule(static)
        for (i32 i = 0; i < n; i++) g2[i] = gx[i] * gx[i] + gy[i] * gy[i];
        ice_coeffs(n, off, nbr, cond, dist, b, Hc, fd, fs, g2, k, fn);
        memcpy(s0, sv, sizeof(double) * (size_t)n);
        // Newton in the surface slope: the flux k(S^2) ds is linearised about the current surface s0 as
        //   q ~ f k ds - (f - 1) k ds0,   f = 1 + 2 se^2 / S^2  (3 for flow straight along the edge)
        // (symmetric; the thickness factor stays a Picard lag). newton = 0 keeps plain Picard (f = 1).
        if (!newton) {
#pragma omp parallel for schedule(static)
            for (i64 q2 = 0; q2 < nnz; q2++) fn[q2] = 1.0;
        }
        // active set
        for (i32 i = 0; i < n; i++) seed[i] = (H[i] > 0.0 || Hc[i] > 0.0 || M[i] > 0.0) ? 1 : 0;
        i32 na = 0;
        for (i32 i = 0; i < n; i++) {
            pos[i] = -1;
            if (fixed[i]) continue;
            int on = seed[i];
            for (i64 s = off[i]; s < off[i + 1] && !on; s++) {
                i32 j = nbr[s];
                if (seed[j] || (fixed[j] && Hfix[j] > 0.0)) on = 1;
            }
            if (on) { pos[i] = na; act[na++] = i; }
        }
        stats[4] = (double)na;
        if (na == 0) { pass++; break; }
        free(x); free(r); free(z); free(p); free(q); free(dinv); free(rhs);
        x = (double *)malloc(sizeof(double) * (size_t)na);
        r = (double *)malloc(sizeof(double) * (size_t)na);
        z = (double *)malloc(sizeof(double) * (size_t)na);
        p = (double *)malloc(sizeof(double) * (size_t)na);
        q = (double *)malloc(sizeof(double) * (size_t)na);
        dinv = (double *)malloc(sizeof(double) * (size_t)na);
        rhs = (double *)malloc(sizeof(double) * (size_t)na);
#pragma omp parallel for schedule(static)
        for (i32 a = 0; a < na; a++) {
            i32 i = act[a];
            double diag = area[i] / dt;
            double f = area[i] * (Hold[i] / dt + M[i]);
            for (i64 s = off[i]; s < off[i + 1]; s++) {
                double kk = k[s];
                if (kk == 0.0) continue;
                i32 j = nbr[s];
                double kt = fn[s] * kk;
                diag += kt;
                f -= kt * (b[i] - b[j]);
                f += (fn[s] - 1.0) * kk * (s0[i] - s0[j]);
                if (fixed[j]) f += kt * Hfix[j];
            }
            dinv[a] = 1.0 / diag;
            rhs[a] = f;
            x[a] = H[i];
        }
        // r = rhs - A x
#pragma omp parallel for schedule(static)
        for (i32 a = 0; a < na; a++) {
            i32 i = act[a];
            double acc = x[a] / dinv[a];
            for (i64 s = off[i]; s < off[i + 1]; s++) {
                double kk = k[s];
                if (kk == 0.0) continue;
                i32 pj = pos[nbr[s]];
                if (pj >= 0) acc -= fn[s] * kk * x[pj];
            }
            r[a] = rhs[a] - acc;
            z[a] = r[a] * dinv[a];
            p[a] = z[a];
        }
        double bnorm = sqrt(dotp(na, rhs, rhs));
        if (bnorm == 0.0) bnorm = 1.0;
        double rz = dotp(na, r, z);
        i32 it = 0;
        for (; it < maxit; it++) {
            double rn = sqrt(dotp(na, r, r));
            if (rn <= tol * bnorm) break;
#pragma omp parallel for schedule(static)
            for (i32 a = 0; a < na; a++) {
                i32 i = act[a];
                double acc = p[a] / dinv[a];
                for (i64 s = off[i]; s < off[i + 1]; s++) {
                    double kk = k[s];
                    if (kk == 0.0) continue;
                    i32 pj = pos[nbr[s]];
                    if (pj >= 0) acc -= fn[s] * kk * p[pj];
                }
                q[a] = acc;
            }
            double pq = dotp(na, p, q);
            if (pq == 0.0) break;
            double alpha = rz / pq;
#pragma omp parallel for schedule(static)
            for (i32 a = 0; a < na; a++) {
                x[a] += alpha * p[a];
                r[a] -= alpha * q[a];
                z[a] = r[a] * dinv[a];
            }
            double rz2 = dotp(na, r, z);
            double beta = rz2 / rz;
            rz = rz2;
#pragma omp parallel for schedule(static)
            for (i32 a = 0; a < na; a++) p[a] = z[a] + beta * p[a];
        }
        cg_total += it;
        // new thickness; zero below zero; Picard change
        change = 0.0;
        clipped = 0.0;
        for (i32 i = 0; i < n; i++) if (!fixed[i] && pos[i] < 0) H[i] = 0.0;
        for (i32 a = 0; a < na; a++) {
            i32 i = act[a];
            double v = x[a];
            if (v < 0.0) { clipped += -v * area[i]; v = 0.0; }
            double d = fabs(v - Hc[i]);
            if (d > change) change = d;
            H[i] = v;
        }
        for (i32 i = 0; i < n; i++) Hc[i] = fixed[i] ? Hfix[i] : (1.0 - relax) * Hc[i] + relax * H[i];
        if (change < picard_tol) { pass++; break; }
    }
    // outputs at the final thickness, with the last pass's coefficients (the flux of the last linear system)
#pragma omp parallel for schedule(static)
    for (i32 i = 0; i < n; i++) sv[i] = b[i] + H[i];
    node_grad(n, off, nbr, ex, ey, sv, gx, gy);
    double calve = 0.0;
    for (i32 i = 0; i < n; i++) {
        gmag[i] = sqrt(gx[i] * gx[i] + gy[i] * gy[i]);
        double out = 0.0;
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            i32 j2 = nbr[s];
            double qq = k[s] * (fn[s] * (sv[i] - sv[j2]) - (fn[s] - 1.0) * (s0[i] - s0[j2]));
            if (qslot) qslot[s] = (float)qq;
            if (qq > 0.0) {
                out += qq;
                if (fixed[nbr[s]] && !fixed[i]) calve += qq;
            }
        }
        qnode[i] = out;
    }
    stats[0] = (double)pass;
    stats[1] = change;
    stats[2] = clipped;
    stats[3] = calve;
    free(Hold); free(Hc); free(gx); free(gy); free(g2); free(sv); free(k); free(fn); free(s0); free(pos); free(act);
    free(seed);
    free(x); free(r); free(z); free(p); free(q); free(dinv); free(rhs);
    return cg_total;
}

// Debris carried by the ice. order: nodes by descending ice surface (every node after the nodes that feed it).
// qslot: flux out of each node along each slot (m^3/yr, lem_ice_step); acc: ice added at the node by a positive
// balance (m^3/yr); src: debris entering the ice at the node (m^3/yr rock: eroded from the bed, fallen from the
// walls). At each node the part of the ice passing through that melts there lets its share of the debris go
// (melt-out till; at the margin, where all of it melts, a moraine); the rest moves on with the ice, split by flux.
// Debris reaching a fixed node goes to `lost` (into the sea or out of the window). dep: m^3/yr per node.
// inflow: the ice entering each node (m^3/yr) when qslot holds only outflows (lem_ice_balance); NULL when qslot is
// antisymmetric (lem_ice_step).
void lem_ice_debris(i32 n, i32 m, const i64 *off, const i32 *nbr, const float *qslot, const double *acc,
                    const double *inflow, const i32 *order, const u8 *fixed, const double *src, double *carry,
                    double *dep, double *lost) {
    double ls = 0.0;
    for (i32 i = 0; i < n; i++) { carry[i] = 0.0; dep[i] = 0.0; }
    for (i32 o = 0; o < m; o++) {
        i32 i = order[o];
        double load = carry[i] + src[i];
        if (load <= 0.0) continue;
        if (fixed[i]) { ls += load; continue; }
        double in = acc[i] > 0.0 ? acc[i] : 0.0, out = 0.0;
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            double qq = qslot[s];
            if (qq > 0.0) out += qq; else if (!inflow) in -= qq;
        }
        if (inflow) in += inflow[i];     // fluxes stored on the donors' slots only (lem_ice_balance)
        if (out <= 0.0) { dep[i] += load; continue; }
        double frac = in > out ? out / in : 1.0;
        dep[i] += (1.0 - frac) * load;
        double send = frac * load / out;
        for (i64 s = off[i]; s < off[i + 1]; s++) {
            double qq = qslot[s];
            if (qq > 0.0) carry[nbr[s]] += send * qq;
        }
    }
    *lost = ls;
}

// ------------------------------------------------------------------------------------------------
// Ice as a perfectly plastic body fed by its balance flux (the production ice model; lem_ice_step's shallow-ice
// dynamics need time steps far below an erosion step on steep 1 km terrain).
//
// lem_ice_plastic: the ice surface over a given extent. Inside it the surface rises from the margin (s = b) so that
// the basal shear stress equals the yield stress tau: (s - b) |grad s| = tau / (rho g) (Nye 1952; the method of
// ice-sheet reconstructions, Benn & Hulton 2010, Gowan et al. 2016). Solved as a Dijkstra-ordered front on the
// graph: s_i = min over settled neighbours j of the root s > max(s_j, b_i) of (s - s_j)(s - b_i) = tau_i d_ij/(rho g)
// (the slope taken along the edge; the stress from the mean thickness on the edge). Nodes outside the extent and fixed nodes are seeds: s = b, or sfix where it is
// given (a window's rim holding its parent's ice).
void lem_ice_plastic(i32 n, const i64 *off, const i32 *nbr, const float *dist, const double *b, const double *tau,
                     const u8 *ext, const u8 *fixed, const double *sfix, double *s) {
    HItem *hp = (HItem *)malloc(sizeof(HItem) * (size_t)(off[n] + n + 1));
    u8 *done = (u8 *)calloc((size_t)n, 1);
    i64 size = 0, seq = 0;
    for (i32 i = 0; i < n; i++) {
        if (!ext[i] || fixed[i]) {
            s[i] = (fixed[i] && sfix) ? sfix[i] : b[i];
            // only seeds that border the extent start the front
            int border = 0;
            for (i64 k = off[i]; k < off[i + 1] && !border; k++) {
                i32 j = nbr[k];
                if (ext[j] && !fixed[j]) border = 1;
            }
            if (border) {
                HItem it = { s[i], seq++, i };
                hpush(hp, &size, it);
            } else {
                done[i] = 1;
            }
        } else {
            s[i] = INFINITY;
        }
    }
    const double rg = ICE_RG;
    while (size > 0) {
        HItem it = hpop(hp, &size);
        i32 j = it.idx;
        if (done[j] || it.key > s[j]) continue;
        done[j] = 1;
        for (i64 k = off[j]; k < off[j + 1]; k++) {
            i32 i = nbr[k];
            if (done[i] || !ext[i] || fixed[i]) continue;
            double c = tau[i] * (double)dist[k] / rg;
            // the stress on the edge from its mean thickness: (s - s_j)(H_i + H_j)/2 = c, exact for Nye's
            // profile on a flat bed (H^2 = 2 tau x / rho g). Where the bed rises above the neighbour's surface
            // the thickness of node i alone bounds it from below: (s - s_j)(s - b_i) = c.
            double hj = s[j] - b[j];
            if (hj < 0.0) hj = 0.0;
            double p = b[i] - hj, a = s[j] - p;
            double cand = 0.5 * ((s[j] + p) + sqrt(a * a + 8.0 * c));
            double a1 = s[j] - b[i];
            double low = 0.5 * ((s[j] + b[i]) + sqrt(a1 * a1 + 4.0 * c));
            if (cand < low) cand = low;
            if (cand < s[i]) {
                s[i] = cand;
                HItem jt = { cand, seq++, i };
                hpush(hp, &size, jt);
            }
        }
    }
    for (i32 i = 0; i < n; i++) if (!isfinite(s[i])) s[i] = b[i];
    free(hp);
    free(done);
}

// lem_ice_balance: the balance flux on an ice surface s. nodes (m of them) in descending s: each takes what its
// upslope neighbours send (in), adds its accumulation src and loses its ablation loss (m^3/yr ice); what is left
// (out) goes on to its lower neighbours in proportion to (slope)^p. thru = in + src: the ice passing through the
// node (what the ice must carry there). qslot: flux out along each slot. A node with nowhere lower keeps its out
// (a sink: ice stranded in a hollow of its own surface).
void lem_ice_balance(i32 n, i32 m, const i64 *off, const i32 *nbr, const float *dist, const double *s,
                     const i32 *nodes, const double *src, const double *loss, double p, double *in, double *out,
                     float *qslot) {
    for (i64 k = 0; k < off[n]; k++) qslot[k] = 0.0f;
    for (i32 i = 0; i < n; i++) { in[i] = 0.0; out[i] = 0.0; }
    for (i32 o = 0; o < m; o++) {
        i32 i = nodes[o];
        double t = in[i] + src[i] - loss[i];
        if (t < 0.0) t = 0.0;
        out[i] = t;
        if (t <= 0.0) continue;
        double wsum = 0.0;
        for (i64 k = off[i]; k < off[i + 1]; k++) {
            double d = s[i] - s[nbr[k]];
            if (d > 0.0) wsum += pow(d / (double)dist[k], p);
        }
        if (wsum <= 0.0) continue;
        for (i64 k = off[i]; k < off[i + 1]; k++) {
            double d = s[i] - s[nbr[k]];
            if (d <= 0.0) continue;
            double q = t * pow(d / (double)dist[k], p) / wsum;
            qslot[k] = (float)q;
            in[nbr[k]] += q;
        }
    }
}

// lem_dilate: out = mask grown by `rings` neighbour rings (breadth-first layers).
void lem_dilate(i32 n, const i64 *off, const i32 *nbr, const u8 *mask, i32 rings, u8 *out) {
    i32 *front = (i32 *)malloc(sizeof(i32) * (size_t)(n > 0 ? n : 1));
    i32 *next = (i32 *)malloc(sizeof(i32) * (size_t)(n > 0 ? n : 1));
    i32 nf = 0;
    for (i32 i = 0; i < n; i++) { out[i] = mask[i] ? 1 : 0; if (mask[i]) front[nf++] = i; }
    for (i32 r = 0; r < rings && nf > 0; r++) {
        i32 nn = 0;
        for (i32 a = 0; a < nf; a++) {
            i32 i = front[a];
            for (i64 k = off[i]; k < off[i + 1]; k++) {
                i32 j = nbr[k];
                if (!out[j]) { out[j] = 1; next[nn++] = j; }
            }
        }
        i32 *t = front; front = next; next = t; nf = nn;
    }
    free(front); free(next);
}
