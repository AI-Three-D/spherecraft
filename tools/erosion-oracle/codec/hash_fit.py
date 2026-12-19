"""Neural field per window (nets.HashField): fit the res of one window, quantise the hash tables, report the rate.

  python hash_fit.py WINDOW_L2_DIR OUT.json [L=8 T=4096 F=2 hidden=32 steps=3000 qbits=8 dev=cpu]

Rate = entropy-coded table entries (uniform quantiser over the table's range, qbits) + the MLP's weights at 16 bit,
over the window's land cells. Error with the quantised tables."""
import json, sys, time
import numpy as np
import torch
sys.path.insert(0, __file__.rsplit("/", 1)[0])
import data as D
import nets

d, out = sys.argv[1], sys.argv[2]
a = dict(x.split("=") for x in sys.argv[3:])
L, T, Fd, hid, steps = int(a.get("L", 8)), int(a.get("T", 4096)), int(a.get("F", 2)), int(a.get("hidden", 32)), int(a.get("steps", 3000))
dev = torch.device(a.get("dev", "cpu"))
w = D.load_window(d)
n = w["res"].shape[0]
yy, xx = np.mgrid[0:n, 0:n]
xy = torch.tensor(np.stack([xx.ravel(), yy.ravel()], 1) / n, dtype=torch.float32, device=dev)
cond = torch.tensor(w["cond"].reshape(7, -1).T, device=dev)
y = torch.tensor(w["res"].ravel() / nets.SCALE, device=dev)
m = torch.tensor(w["land"].ravel().astype(np.float32), device=dev)
torch.manual_seed(0)
f = nets.HashField(L=L, T=T, Fd=Fd, top=n, hidden=hid).to(dev)
opt = torch.optim.Adam([{"params": [f.tables], "lr": 1e-2}, {"params": f.mlp.parameters(), "lr": 3e-3}], eps=1e-12)
t0 = time.time()
B = 32768
for it in range(steps):
    idx = torch.randint(0, xy.shape[0], (B,), device=dev)
    loss = ((f(xy[idx], cond[idx]) - y[idx]) ** 2 * m[idx]).mean()
    opt.zero_grad(); loss.backward(); opt.step()
    if it % 1000 == 0:
        print(it, loss.item(), f"{time.time() - t0:.0f}s", flush=True)


def evaluate():
    with torch.no_grad():
        p = torch.cat([f(xy[i:i + 65536], cond[i:i + 65536]) for i in range(0, xy.shape[0], 65536)])
    e = (p.cpu().numpy() * nets.SCALE - w["res"].ravel())[w["land"].ravel()]
    return dict(rms=float(np.sqrt((e ** 2).mean())), p99=float(np.percentile(np.abs(e), 99)), max=float(np.abs(e).max())), p


res = {}
full, _ = evaluate()
res["float"] = full
tab = f.tables.detach().clone()
nl = int(w["land"].sum())
for qb in (8, 6, 4):
    lo, hi = float(tab.min()), float(tab.max())
    s = (hi - lo) / (2 ** qb - 1)
    q = torch.round((tab - lo) / s)
    with torch.no_grad():
        f.tables.copy_(q * s + lo)
    e, p = evaluate()
    _, c = np.unique(q.cpu().numpy(), return_counts=True)
    pr = c / c.sum()
    bits = float(-(c * np.log2(pr)).sum()) + 16 * sum(x.numel() for x in f.mlp.parameters())
    res[f"q{qb}"] = dict(bits=bits / nl, **e)
    with torch.no_grad():
        f.tables.copy_(tab)
res.update(L=L, T=T, F=Fd, hidden=hid, steps=steps, params=nets.nparams(f), land_cells=nl, res_std=float(w["res"][w["land"]].std()),
           seconds=time.time() - t0)
json.dump(res, open(out, "w"), indent=1)
print(json.dumps({k: v for k, v in res.items()}, indent=0))
