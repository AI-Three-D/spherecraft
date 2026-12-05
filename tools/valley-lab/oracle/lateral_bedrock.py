"""Curvature-driven bank erosion on the same mesh as fluvial incision."""

import numpy as np
from scipy.sparse import csr_matrix


class LateralBedrock:
    """Continuous bank retreat based on the Langston–Tucker lateral erosion law.

    A flow turn abrades the facing bank. Material removed from these
    coarse control volumes is counted as sediment exported downstream.
    """

    def __init__(self, process, rate):
        self.rate = rate
        self.process = process
        self.positions = process.sample_positions.T * process.terrain.dx
        triangles = process.point_to_node[process.mesh.simplices]
        a = triangles.ravel()
        b = triangles[:, [1, 2, 0]].ravel()
        n = len(process.surface)
        neighbors = csr_matrix((np.ones(len(a)*2), (np.r_[a, b], np.r_[b, a])), shape=(n, n))
        counts = np.diff(neighbors.indptr)
        row = np.repeat(np.arange(n), counts)
        column = np.arange(len(row)) - neighbors.indptr[row]
        self.neighbors = np.full((n, counts.max()), -1, dtype=np.int32)
        self.neighbors[row, column] = neighbors.indices

    def advance(self, years):
        process = self.process
        graph = process.graph.impl()
        height = process.surface
        runoff = process.graph.accumulate(process.rain)
        discharge = runoff - 80_000.
        channel = np.flatnonzero((discharge > 0) & ~process.fixed & (graph.donors_count > 0))
        downstream = graph.receivers[channel, 0].astype(np.intp)
        donors = graph.donors[channel].astype(np.intp)
        valid = (donors >= 0) & (donors < len(height)) & (donors != channel[:, None])
        donors = np.where(valid, donors, channel[:, None])
        dominant = np.argmax(np.where(valid, runoff[donors], -1.), axis=1)
        upstream = donors[np.arange(len(donors)), dominant]
        has_reach = ((downstream >= 0) & (downstream < len(height))
                     & (channel != downstream) & (channel != upstream))
        channel, upstream, downstream = channel[has_reach], upstream[has_reach], downstream[has_reach]

        position = self.positions[channel]
        previous = position - self.positions[upstream]
        following = self.positions[downstream] - position
        a = np.linalg.norm(previous, axis=1)
        b = np.linalg.norm(following, axis=1)
        turn = following / b[:, None] - previous / a[:, None]
        radius_factor = 2 * np.linalg.norm(turn, axis=1) / (a + b)
        grade = np.maximum(0., (height[channel] - height[downstream]) / b)
        retreat = self.rate * discharge[channel] * grade * radius_factor
        bank = self.neighbors[channel]
        valid = (bank >= 0) & ~process.fixed[np.maximum(bank, 0)]
        valid &= (bank != upstream[:, None]) & (bank != downstream[:, None])
        bank = np.where(valid, bank, channel[:, None])
        vector = self.positions[bank] - position[:, None]
        length = np.linalg.norm(vector, axis=2)
        face = -np.einsum("ijk,ik->ij", vector, turn)
        face /= np.maximum(length * np.linalg.norm(turn, axis=1)[:, None], 1e-6)
        face = np.maximum(face, 0.)**4 * valid
        # Boundary shear acts only over the hydraulic depth. The entire
        # node can disappear when sufficient material has been exported.
        depth = .45 * (runoff[channel] / 180_000.)**.27
        ledge = height[channel, None] + .22 * depth[:, None]
        room = np.maximum(0., height[bank] - np.maximum(ledge, process.floor[bank] + .01))
        width = np.sqrt(process.areas[bank])
        volume_fraction = retreat[:, None] * face * depth[:, None] / np.maximum(width * room, 1e-6)
        cut = room * -np.expm1(-years * volume_fraction)
        lowered = np.zeros_like(height)
        np.maximum.at(lowered, bank, cut)
        height -= lowered
        return float(np.sum(lowered * process.areas))
