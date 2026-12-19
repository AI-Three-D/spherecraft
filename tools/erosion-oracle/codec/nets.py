"""Networks for the stored level below L1 (torch). All predict res = L2 - L1 upsampled (metres / SCALE) at 50 m cells
from the conditioning channels (data.py COND_NAMES), which the decoder has at runtime from the atlas.

  SR       zero-latent super-resolution: cond -> res (0 bytes stored; its error is the floor the codes must beat)
  CAE      conditional autoencoder: encoder(res, cond) -> latent grid at 1/8 (C channels), quantised to integers and
           entropy coded under a prior conditioned on cond (the decoder has cond, so the prior costs nothing);
           decoder(latent, cond) -> res. The decoder is the part that runs in WGSL.
  HashField  per-window neural field: multiresolution hash grid + small MLP (with cond), fitted per window.
"""
import math
import torch
import torch.nn as nn
import torch.nn.functional as F

SCALE = 20.0          # metres per unit of res in the networks
NC = 7                # conditioning channels


def nparams(m):
    return sum(p.numel() for p in m.parameters())


class Res(nn.Module):
    def __init__(self, c, dil=1):
        super().__init__()
        self.a = nn.Conv2d(c, c, 3, padding=dil, dilation=dil)
        self.b = nn.Conv2d(c, c, 3, padding=1)

    def forward(self, x):
        return x + self.b(F.gelu(self.a(F.gelu(x))))


class SR(nn.Module):
    def __init__(self, c=32, dils=(1, 2, 4, 8)):
        super().__init__()
        self.inp = nn.Conv2d(NC, c, 3, padding=1)
        self.body = nn.Sequential(*[Res(c, d) for d in dils])
        self.out = nn.Conv2d(c, 1, 3, padding=1)

    def forward(self, cond):
        return self.out(F.gelu(self.body(self.inp(cond))))[:, 0]


class Decoder(nn.Module):
    """latent (C, 1/8) + cond (full) -> res. Upsampling: nearest x2 then 3x3 conv (no transposed-conv checkerboard)."""

    def __init__(self, C=8, w=(48, 32, 24), cw=16, down=3):
        super().__init__()
        self.down = down
        self.l0 = nn.Conv2d(C, w[0], 3, padding=1)
        if down == 2:   # latents at 1/4: l0 makes u2's input width
            self.l0 = nn.Conv2d(C, w[1], 3, padding=1)
        self.u1 = nn.Conv2d(w[0], w[1], 3, padding=1)
        self.u2 = nn.Conv2d(w[1], w[2], 3, padding=1)
        self.u3 = nn.Conv2d(w[2], w[2], 3, padding=1)
        self.c0 = nn.Conv2d(NC, cw, 3, padding=1)
        self.f1 = nn.Conv2d(w[2] + cw, w[2], 3, padding=1)
        self.f2 = nn.Conv2d(w[2], 1, 3, padding=1)

    def forward(self, y, cond):
        x = F.gelu(self.l0(y))
        for conv in (self.u1, self.u2, self.u3)[3 - self.down:]:
            x = F.gelu(conv(F.interpolate(x, scale_factor=2, mode="nearest")))
        x = torch.cat([x, F.gelu(self.c0(cond))], 1)
        return self.f2(F.gelu(self.f1(x)))[:, 0]


class Encoder(nn.Module):
    def __init__(self, C=8, w=64, down=3):
        super().__init__()
        layers = [nn.Conv2d(1 + NC, w, 5, stride=2, padding=2), nn.GELU()]
        for _ in range(down - 1):
            layers += [nn.Conv2d(w, w, 5, stride=2, padding=2), nn.GELU()]
        self.net = nn.Sequential(*layers, nn.Conv2d(w, w, 3, padding=1), nn.GELU(), nn.Conv2d(w, C, 3, padding=1))

    def forward(self, res, cond):
        return self.net(torch.cat([res[:, None], cond], 1))


class Prior(nn.Module):
    """Gaussian mean / scale of each latent from cond pooled to 1/8."""

    def __init__(self, C=8, w=32, down=3):
        super().__init__()
        self.down = down
        self.net = nn.Sequential(nn.Conv2d(NC, w, 3, padding=1), nn.GELU(), nn.Conv2d(w, w, 3, padding=1), nn.GELU(),
                                 nn.Conv2d(w, 2 * C, 3, padding=1))

    def forward(self, cond):
        p = self.net(F.avg_pool2d(cond, 2 ** self.down))
        mu, ls = p.chunk(2, 1)
        return mu, F.softplus(ls) + 0.11


def gauss_bits(y, mu, sigma):
    """-log2 P(y) of integers y under N(mu, sigma) discretised to unit bins."""
    d = torch.distributions.Normal(mu, sigma)
    p = (d.cdf(y + 0.5) - d.cdf(y - 0.5)).clamp_min(1e-9)
    return -torch.log2(p)


class CAE(nn.Module):
    def __init__(self, C=8, dec_w=(48, 32, 24), enc_w=64, down=3):
        super().__init__()
        self.C = C
        self.enc, self.dec, self.prior = Encoder(C, enc_w, down), Decoder(C, dec_w, down=down), Prior(C, down=down)

    def forward(self, res, cond, train=True):
        y = self.enc(res, cond)
        mu, sigma = self.prior(cond)
        yq = y + (torch.rand_like(y) - 0.5) if train else torch.round(y - mu) + mu
        # code the integer offset from the prior's mean (the decoder knows mu)
        bits = gauss_bits(yq - mu, torch.zeros_like(mu), sigma) if not train else gauss_bits(yq - mu, 0 * mu, sigma)
        return self.dec(yq, cond), bits


class HashField(nn.Module):
    """Instant-NGP style 2-D multiresolution hash grid (L levels, T entries, Fd features) + MLP with cond."""

    def __init__(self, L=8, T=2 ** 12, Fd=2, base=8, top=384, hidden=32):
        super().__init__()
        self.L, self.T, self.Fd = L, T, Fd
        self.res = [int(base * (top / base) ** (l / max(L - 1, 1))) for l in range(L)]
        self.tables = nn.Parameter(torch.zeros(L, T, Fd).uniform_(-1e-3, 1e-3))
        self.mlp = nn.Sequential(nn.Linear(L * Fd + NC, hidden), nn.GELU(), nn.Linear(hidden, hidden), nn.GELU(),
                                 nn.Linear(hidden, 1))

    def encode(self, xy):
        """xy in [0, 1]^2, (n, 2)."""
        feats = []
        P = torch.tensor([1, 2654435761], device=xy.device, dtype=torch.int64)
        for l, R in enumerate(self.res):
            p = xy * R
            i = torch.floor(p).long()
            f = p - i
            acc = 0
            for dx in (0, 1):
                for dy in (0, 1):
                    c = i + torch.tensor([dx, dy], device=xy.device)
                    if (R + 1) ** 2 <= self.T:
                        idx = c[:, 0] * (R + 1) + c[:, 1]
                    else:
                        idx = ((c[:, 0] * P[0]) ^ (c[:, 1] * P[1])) % self.T
                    w = (f[:, 0] if dx else 1 - f[:, 0]) * (f[:, 1] if dy else 1 - f[:, 1])
                    acc = acc + w[:, None] * self.tables[l, idx]
            feats.append(acc)
        return torch.cat(feats, 1)

    def forward(self, xy, cond):
        return self.mlp(torch.cat([self.encode(xy), cond], 1))[:, 0]
