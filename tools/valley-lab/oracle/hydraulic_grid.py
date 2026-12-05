"""Reference transport on a metric routing grid coupled to an active terrain mesh."""
import fastscapelib as fs
import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates

from forcing import layer_factor


def discharge_per_width(q, node_width, reference_width):
    channel_width = reference_width * (q / 500_000.)**.35
    return q * reference_width / np.maximum(node_width, channel_width)


class HydraulicGrid:
    def __init__(self, terrain, spacing, k, slope_exponent, reference_width, support):
        self.stride = spacing // terrain.dx
        self.dx = spacing
        self.width = reference_width
        self.support = support
        self.sample = np.s_[::self.stride, ::self.stride]
        self.water = terrain.water[self.sample]
        self.level = terrain.level[self.sample]
        self.uplift = terrain.uplift[self.sample]
        self.strata = terrain.strata_offset
        if self.strata is not None:
            self.strata = terrain.strata_offset[self.sample], terrain.strata_strength[self.sample]
        self.active = terrain.active[self.sample]
        self.k = np.where(self.active, k * terrain.erodibility[self.sample], 0)
        grid = self.grid = fs.RasterGrid(self.k.shape, [spacing] * 2, fs.NodeStatus.FIXED_VALUE)
        self.graph = fs.FlowGraph(grid, [fs.PFloodSinkResolver(), fs.MultiFlowRouter(slope_exponent)])
        self.graph.base_levels = np.flatnonzero((terrain.rim | terrain.ocean)[self.sample])
        self.eroder = fs.SPLEroder(self.graph, self.k, .5, 1.)
        # Conservatively aggregate all parent inflow. The first active metric
        # cell receives a boundary flux even if the nearest vertex is on the rim.
        y, x = np.indices(terrain.base.shape)
        metric_y = np.clip(np.rint(y / self.stride).astype(np.int32), 1, self.k.shape[0] - 2)
        metric_x = np.clip(np.rint(x / self.stride).astype(np.int32), 1, self.k.shape[1] - 2)
        self.inlet = (metric_y * self.k.shape[1] + metric_x).ravel()
        self.input_area = terrain.dx**2

    def incision(self, raster, rainfall, inflow, age, dt, positions):
        cut = self.metric_cut(raster[self.sample], rainfall, inflow, age, dt)
        return map_coordinates(cut, positions / self.stride, order=1)

    def metric_cut(self, height, rainfall, inflow, age, dt):
        # The current independently evolved terrain supplies the routing
        # elevations on every step. This is a two-way coupling.
        surface = height.copy()
        if self.support:
            smoothed = gaussian_filter(surface, self.support / self.dx)
            surface[self.active] = smoothed[self.active]
        surface[self.water] = self.level[self.water]
        self.graph.update_routes(surface)
        received = np.bincount(self.inlet, inflow.ravel() * self.input_area, minlength=surface.size)
        q = self.graph.accumulate(rainfall[self.sample] + received.reshape(surface.shape) / self.dx**2)
        if self.width:
            q = discharge_per_width(q, self.dx, self.width)
        if self.support:
            q = gaussian_filter(q, self.support / self.dx)
        if self.strata is not None:
            self.eroder.k_coef = self.k * layer_factor(surface - age * self.uplift, *self.strata)
        cut = self.eroder.erode(surface, q, dt)
        if self.support:
            cut = gaussian_filter(cut, self.support / self.dx)
        return cut
