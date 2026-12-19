"""Train and evaluate the codecs of nets.py on oracle L2 windows.

  python train.py ROOT[,ROOT2] OUT_DIR MODEL [key=value ...]
    MODEL: sr | cae
    keys: C (latent channels, 8), lam (rate weight, bits per cell against MSE in SCALE units, 0.01), steps (4000),
          patch (128), batch (16), lr (2e-3), test (comma list of window names held out; default every 4th window
          per landform), dec (decoder widths, 48-32-24), seed

Writes OUT_DIR/MODEL-tag.pt (state dict), OUT_DIR/MODEL-tag.json (shape, parameters, rate and error on the held-out
windows: per window and per landform) and OUT_DIR/MODEL-tag-pred/NAME.npy (decoded res of the held-out windows)."""
import json, os, sys, time
import numpy as np
import torch
import torch.nn.functional as F

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import data as Dt
import nets

args = dict(a.split("=", 1) for a in sys.argv[4:])
roots, out_dir, model_kind = sys.argv[1].split(","), sys.argv[2], sys.argv[3]
C, lam = int(args.get("C", 8)), float(args.get("lam", 0.01))
steps, patch, batch, lr = int(args.get("steps", 4000)), int(args.get("patch", 128)), int(args.get("batch", 16)), float(args.get("lr", 2e-3))
dec_w = tuple(int(x) for x in args.get("dec", "48-32-24").split("-"))
down = int(args.get("down", 3))
tag = args.get("tag", f"C{C}-d{down}-{args.get('dec', '48-32-24')}-lam{lam}" if model_kind == "cae" else "base")
torch.manual_seed(int(args.get("seed", 0)))
dev = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
os.makedirs(out_dir, exist_ok=True)

lf = np.load(f"{Dt.DATA}/codec-2026-12-19/landform.npy")
names = json.load(open(f"{Dt.DATA}/codec-2026-12-19/landform.json"))["names"]
wins = [Dt.load_window(d, lf) for r in roots for d in Dt.windows(r)]
for w in wins:
    w["dom"] = names[int(np.bincount(w["cls"][w["land"]], minlength=len(names)).argmax())] if w["land"].any() else "ocean"
if "test" in args:
    # a file of window names, one a line (names hold commas)
    test = {l.strip() for l in open(args["test"]) if l.strip()}
    missing = test - {w["name"] for w in wins}
    if missing:
        raise SystemExit(f"test windows not found: {sorted(missing)}")
else:
    test, seen = set(), {}
    for w in sorted(wins, key=lambda w: w["name"]):
        seen[w["dom"]] = seen.get(w["dom"], 0) + 1
        if seen[w["dom"]] % 4 == 0:
            test.add(w["name"])
train_w = [w for w in wins if w["name"] not in test]
test_w = [w for w in wins if w["name"] in test]
print(f"{len(train_w)} train, {len(test_w)} test windows on {dev}", flush=True)

tens = lambda a: torch.from_numpy(np.ascontiguousarray(a)).to(dev)
TR = [(tens(w["res"] / nets.SCALE), tens(w["cond"]), tens(w["land"].astype(np.float32))) for w in train_w]


def sample_batch():
    r, c, m = [], [], []
    for _ in range(batch):
        k = np.random.randint(len(TR))
        R, Cc, M = TR[k]
        n = R.shape[0]
        i, j = np.random.randint(0, n - patch + 1, 2)
        i, j = i // 8 * 8, j // 8 * 8   # whole latents
        rr, cc, mm = R[i:i + patch, j:j + patch], Cc[:, i:i + patch, j:j + patch], M[i:i + patch, j:j + patch]
        if np.random.rand() < 0.5:   # flips: the ground has no preferred side (gradient channels flip with it)
            rr, cc, mm = rr.flip(1), cc.flip(2), mm.flip(1)
            cc = torch.cat([cc[:1], -cc[1:2], cc[2:]])
        r.append(rr); c.append(cc); m.append(mm)
    return torch.stack(r), torch.stack(c), torch.stack(m)


model = (nets.SR() if model_kind == "sr" else nets.CAE(C, dec_w, down=down)).to(dev)
opt = torch.optim.Adam(model.parameters(), lr=lr)
sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=lr, total_steps=steps, pct_start=0.05)
t0 = time.time()
for it in range(steps):
    r, c, m = sample_batch()
    if model_kind == "sr":
        pred = model(c)
        loss = ((pred - r) ** 2 * m).sum() / m.sum().clamp_min(1)
        bpc = torch.zeros(())
    else:
        pred, bits = model(r, c, train=True)
        mse = ((pred - r) ** 2 * m).sum() / m.sum().clamp_min(1)
        bpc = bits.sum() / (m.sum().clamp_min(1))
        loss = mse + lam * bpc
    opt.zero_grad()
    loss.backward()
    torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
    opt.step(); sched.step()
    if it % 500 == 0 or it == steps - 1:
        print(f"{it} loss {loss.item():.4f} bits/cell {bpc.item():.3f} {time.time() - t0:.0f}s", flush=True)

# evaluation on whole held-out windows (rounded latents, real bit counts)
model.eval()
pred_dir = f"{out_dir}/{model_kind}-{tag}-pred"
os.makedirs(pred_dir, exist_ok=True)
rows = []
with torch.no_grad():
    for w in test_w:
        r, c = tens(w["res"] / nets.SCALE)[None], tens(w["cond"])[None]
        if model_kind == "sr":
            p, bits = model(c), 0.0
        else:
            p, b = model(r, c, train=False)
            bits = float(b.sum())
        e = (p[0].cpu().numpy() * nets.SCALE - w["res"])[w["land"]]
        np.save(f"{pred_dir}/{w['name']}.npy", (p[0].cpu().numpy() * nets.SCALE).astype(np.float32))
        nl = int(w["land"].sum())
        rows.append(dict(name=w["name"], dom=w["dom"], land_cells=nl, bits=bits / max(nl, 1), res_std=float(w["res"][w["land"]].std()),
                         rms=float(np.sqrt((e ** 2).mean())), p99=float(np.percentile(np.abs(e), 99)), max=float(np.abs(e).max())))
        print(rows[-1], flush=True)
meta = dict(model=model_kind, tag=tag, C=C, down=down, lam=lam, steps=steps, patch=patch, batch=batch, dec=dec_w,
            params=nets.nparams(model), decoder_params=nets.nparams(model.dec) if model_kind == "cae" else nets.nparams(model),
            train=[w["name"] for w in train_w], test=rows, seconds=time.time() - t0,
            mean_bits=float(np.sum([r["bits"] * r["land_cells"] for r in rows]) / np.sum([r["land_cells"] for r in rows])),
            rms=float(np.sqrt(np.sum([r["rms"] ** 2 * r["land_cells"] for r in rows]) / np.sum([r["land_cells"] for r in rows]))))
json.dump(meta, open(f"{out_dir}/{model_kind}-{tag}.json", "w"), indent=1)
torch.save(model.state_dict(), f"{out_dir}/{model_kind}-{tag}.pt")
print("params", meta["params"], "decoder", meta["decoder_params"], "bits", round(meta["mean_bits"], 3), "rms", round(meta["rms"], 2))
