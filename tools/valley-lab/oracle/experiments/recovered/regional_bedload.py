"""Matched offline bedload comparison on Fastscape's irregular flow graph."""

import ctypes as C
import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, "tools/valley-lab/oracle")
from forcing import Forcing
from run import Terrain
import spawn_regional_nest as nest

ROOT = Path("/private/tmp/spherecraft-spawn")
LIBRARY = C.CDLL(str(ROOT / "regional_bedload.dylib"))
I32 = np.ctypeslib.ndpointer(np.int32, flags="C_CONTIGUOUS")
F64 = np.ctypeslib.ndpointer(np.float64, flags="C_CONTIGUOUS")
U8 = np.ctypeslib.ndpointer(np.uint8, flags="C_CONTIGUOUS")
LIBRARY.bedload.argtypes = [C.c_int64, I32, I32, F64, U8, U8, F64, F64, F64,
                            C.c_double, C.c_double, F64, F64, F64]
LIBRARY.bedload.restype = None


class BedloadFastscape(nest.DebrisFlowFastscape):
    capacity = 0.
    budget = np.zeros(4)

    def apply_channel_discharge(self, q):
        self.transport_q = q.copy()
        super().apply_channel_discharge(q)

    def incision_cut(self, dt, runoff):
        cut = super().incision_cut(dt, runoff)
        graph = self.graph.impl()
        np.clip(cut, 0., np.maximum(self.surface - self.floor - .01, 0.), out=cut)
        cut[self.fixed] = 0.
        LIBRARY.bedload(
            len(cut), np.ascontiguousarray(graph.nodes_indices_bottomup, dtype=np.int32),
            np.ascontiguousarray(graph.receivers[:, 0], dtype=np.int32),
            np.ascontiguousarray(graph.receivers_distance[:, 0]), self.fixed.view(np.uint8),
            self.water.view(np.uint8), self.areas, self.surface, self.transport_q,
            dt, self.capacity, cut, np.zeros_like(cut), self.budget,
        )
        return cut


def main():
    output, parent, scale, years, step = sys.argv[1:]
    outfile = ROOT / "massif" / f"{output}.npz"
    capacity = float(scale)
    if capacity:
        BedloadFastscape.capacity = capacity
        nest.DebrisFlowFastscape = BedloadFastscape
    native = Path("/private/tmp/spherecraft-oracle-coarse/lakes.f32")
    terrain = Terrain(native, forcing=Forcing(geology=.31))
    h, raw, report = nest.run(terrain, ROOT / "massif" / f"{parent}.npz",
                              int(years), int(step), None, mesh="blue-noise", debris_flows=True)
    report["bedloadCapacityScale"] = capacity
    if capacity:
        produced, deposited, exported, stored = BedloadFastscape.budget
        report.update(sedimentErodedM3=produced, sedimentDepositedM3=deposited, sedimentExportedM3=exported,
                      sedimentDeliveredToFixedLakesM3=stored,
                      relativeSedimentMassResidual=float((produced-deposited-exported-stored)/produced))
    np.savez(outfile, height=h.astype("<f4"), initial=raw.astype("<f4"))
    outfile.with_suffix(".json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report), flush=True)


if __name__ == "__main__":
    main()
