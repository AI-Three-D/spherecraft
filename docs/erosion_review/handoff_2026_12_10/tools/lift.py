# Re-seat the camera poses on another build's ground: the same height above the local ground (max in ~600 m) as before.
import sys, json, numpy as np
D = '/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/'
def load(name):
    m = json.load(open(D + name + '/meta.json')); N = m['N']
    return np.load(D + name + '/h.npy').reshape(6, N, N), N, m['radius']
A, NA, R = load(sys.argv[2]); B, NB, _ = load(sys.argv[3])
def ground(H, N, p, r=1):
    p = np.asarray(p, float); a = int(np.argmax(np.abs(p))); s = np.sign(p[a])
    fc = {(0, 1): 0, (0, -1): 1, (1, 1): 2, (1, -1): 3, (2, 1): 4, (2, -1): 5}[(a, int(s))]
    q = p / abs(p[a])
    X, Y = {0: (-q[2], q[1]), 1: (q[2], q[1]), 2: (q[0], -q[2]), 3: (q[0], q[2]), 4: (q[0], q[1]), 5: (-q[0], q[1])}[fc]
    i = min(N - 1, int((X + 1) / 2 * N)); j = min(N - 1, int((Y + 1) / 2 * N))
    return float(H[fc, max(0, j - r):j + r + 1, max(0, i - r):i + r + 1].max())
for line in open(sys.argv[1]):
    name, pos, look = line.split()
    p = np.array(list(map(float, pos.split(',')))); l = np.array(list(map(float, look.split(','))))
    above = np.linalg.norm(p) - R - ground(A, NA, p)
    lift = max(ground(B, NB, p) + max(above, 60.0) + R - np.linalg.norm(p), 0.0)
    n = p / np.linalg.norm(p)
    p2, l2 = p + n * lift, l + n * lift
    print(name, ','.join(f'{v:.1f}' for v in p2), ','.join(f'{v:.1f}' for v in l2), file=sys.stdout)
    print(f'{name}: {above:.0f} m above {sys.argv[2]}, lifted {lift:.0f} m', file=sys.stderr)
