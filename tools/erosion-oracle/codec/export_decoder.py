"""Export a trained CAE decoder for wgslDecoder.js, with a test vector (latent, cond -> torch output) to check the WGSL.

  python export_decoder.py MODEL.pt C DEC_WIDTHS OUT.json [P M]"""
import json, sys
import numpy as np
import torch
sys.path.insert(0, __file__.rsplit("/", 1)[0])
import nets

pt, C, dec, out = sys.argv[1], int(sys.argv[2]), tuple(int(x) for x in sys.argv[3].split("-")), sys.argv[4]
P, M = (int(sys.argv[5]), int(sys.argv[6])) if len(sys.argv) > 6 else (64, 2)
down = int(sys.argv[7]) if len(sys.argv) > 7 else 3
m = nets.CAE(C, dec, down=down)
m.load_state_dict(torch.load(pt, map_location="cpu"))
d = m.dec.eval()
layers = []
for name in ("l0", "u1", "u2", "u3", "c0", "f1", "f2")[:1] + ("u1", "u2", "u3")[3 - down:] + ("c0", "f1", "f2"):
    conv = getattr(d, name)
    layers.append(dict(name=name, cin=conv.in_channels, cout=conv.out_channels,
                       w=conv.weight.detach().numpy().reshape(-1).tolist(), b=conv.bias.detach().numpy().tolist()))
k = 2 ** down
S8 = P // k + 2 * M
g = torch.Generator().manual_seed(1)
lat = torch.round(torch.randn(1, C, S8, S8, generator=g) * 2)
cond = torch.randn(1, nets.NC, k * S8, k * S8, generator=g) * 0.3
with torch.no_grad():
    # the WGSL GELU is the tanh form: compare with it
    ref = d(lat, cond)[0]
json.dump(dict(C=C, dec=dec, P=P, M=M, down=down, scale=nets.SCALE, layers=layers,
               test=dict(latent=lat.reshape(-1).tolist(), cond=cond.reshape(-1).tolist(), out=ref.reshape(-1).tolist())),
          open(out, "w"))
print("decoder params", sum(len(l["w"]) + len(l["b"]) for l in layers), "page", P, "margin", M, "down", down)
