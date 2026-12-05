"""Experimental seeded downhill stream-power routing on a raster.

This is not a complete water solver. Explicit parent inflow and caller-owned
water routes can be accumulated, but water levels and sediment are not solved.
The random selection is fixed in world position, so repeated steps use the
same local choice. No lakes or visible rivers are created.

Lake routes that could leave an identified lake are rejected by default: a
receiver graph alone does not provide storage, evaporation or an outflow
budget. The explicit passthrough override is for diagnostics only.
"""
import numpy as np

from process_mesh import projected_jitter_points
from flow_partition import accumulate
from sediment_flux import SedimentConfig, deliver_sediment


class StochasticFlow:
    def __init__(self, terrain, incision, diffusivity, *, flow_receivers=None, sediment=None,
                 allow_unbudgeted_lake_routes=False):
        self.terrain = terrain
        self.incision = float(incision)
        self.diffusivity = float(diffusivity)
        if not np.isfinite([self.incision, self.diffusivity]).all() or min(self.incision, self.diffusivity) < 0:
            raise ValueError("incision and diffusivity must be finite and nonnegative")
        if not isinstance(allow_unbudgeted_lake_routes,bool):
            raise ValueError('lake passthrough override must be boolean')
        lake_edges=np.asarray(terrain.lake_receivers).ravel()
        sources=np.flatnonzero(terrain.lake.ravel()&(lake_edges>=0))
        if sources.size and not allow_unbudgeted_lake_routes:
            targets=lake_edges[sources]
            lake_mask=terrain.lake.ravel()
            owners=getattr(terrain,'lake_owner',None)
            owners=np.zeros(lake_mask.shape,dtype=np.uint32) if owners is None else np.asarray(owners).ravel()
            if (np.any(~lake_mask[targets]) or np.any(owners[sources]==0) or
                np.any(owners[sources]!=owners[targets])):
                raise ValueError('unbudgeted lake outflow or unidentified lake route is not supported')
        self.height = terrain.base.copy()
        rows, cols = terrain.base.shape
        y, x = np.indices((rows, cols))
        points = np.column_stack((x.ravel(), y.ravel())).astype(float)
        meta = getattr(terrain, "meta", {})
        if any(key in meta for key in ("lat", "lon", "radius")):
            jitter = projected_jitter_points(points, np.zeros((rows, cols), dtype=bool), (rows, cols), terrain.dx, meta)
            self.choice = np.clip((jitter[:, 0] - points[:, 0]) / .76 + .5, 0., np.nextafter(1., 0.))
        else:
            # A standalone planar raster has an optional world-space centre.
            # Different windows agree only if callers provide a shared origin.
            origin = np.asarray(meta.get("originSouthEastM", (0., 0.)), dtype=float)
            if origin.shape != (2,) or not np.isfinite(origin).all():
                raise ValueError("planar origin must contain finite south and east coordinates")
            ix = np.floor(points[:, 0] - (cols - 1) * .5 + origin[1] / terrain.dx).astype(np.int64).astype(np.uint32)
            iy = np.floor(points[:, 1] - (rows - 1) * .5 + origin[0] / terrain.dx).astype(np.int64).astype(np.uint32)
            hashed = ix * np.uint32(0x9E3779B1) ^ iy * np.uint32(0x85EBCA77) ^ np.uint32(30241)
            hashed ^= hashed >> 16
            hashed *= np.uint32(0x7FEB352D)
            hashed ^= hashed >> 15
            hashed *= np.uint32(0x846CA68B)
            hashed ^= hashed >> 16
            self.choice = hashed.astype(float) / 2**32
        self.receiver = np.full(rows * cols, -1, dtype=np.int64)
        self.discharge = np.zeros(rows * cols)
        self.last_surface = self.height.copy()
        if sediment is not None and not isinstance(sediment, SedimentConfig):
            raise ValueError('sediment must be a SedimentConfig')
        self.sediment = sediment
        self.sediment_held = np.zeros(terrain.base.shape, dtype=float)
        self.sediment_eroded_m3 = self.sediment_deposited_m3 = self.sediment_exported_m3 = 0.
        self.fixed_receivers = None
        if flow_receivers is not None:
            supplied = np.asarray(flow_receivers)
            if supplied.shape != terrain.base.shape:
                raise ValueError("flow receivers must match the terrain")
            # Also checks neighbour edges, integer indices and cycles.
            accumulate(supplied, np.zeros(terrain.base.shape))
            expected_water = np.where(terrain.river, terrain.river_receivers,
                                      np.where(terrain.lake, terrain.lake_receivers, -1))
            if np.any(supplied[terrain.water] != expected_water[terrain.water]):
                raise ValueError("flow receivers conflict with supplied water routes")
            self.fixed_receivers = supplied.astype(np.int64, copy=True).ravel()
            self.fixed_receivers.setflags(write=False)

    def route(self):
        terrain = self.terrain
        rows, cols = terrain.base.shape
        count, dx = rows * cols, terrain.dx
        surface = np.where(terrain.water, terrain.level, self.height)
        self.last_surface[:] = surface
        z = surface.ravel()
        cell = np.arange(count).reshape(rows, cols)
        weights = np.zeros((8, rows, cols), dtype=np.float64)
        target = np.full((8, rows, cols), -1, dtype=np.int64)
        offsets = ((-1, 0), (0, -1), (0, 1), (1, 0), (-1, -1), (-1, 1), (1, -1), (1, 1))
        for i, (dy, dx_cell) in enumerate(offsets):
            source_y, dest_y = slice(max(0, -dy), min(rows, rows - dy)), slice(max(0, dy), min(rows, rows + dy))
            source_x, dest_x = slice(max(0, -dx_cell), min(cols, cols - dx_cell)), slice(max(0, dx_cell), min(cols, cols + dx_cell))
            distance = dx * np.hypot(dy, dx_cell)
            slope = (surface[source_y, source_x] - surface[dest_y, dest_x]) / distance
            weights[i, source_y, source_x] = np.maximum(slope, 0.)
            target[i, source_y, source_x] = cell[dest_y, dest_x]
        weights[:, ~terrain.active] = 0.
        weights = weights.reshape(8, -1)
        target = target.reshape(8, -1)
        total = weights.sum(axis=0)
        valid = total > 0.
        threshold = self.choice * total
        selected = np.argmax(np.cumsum(weights, axis=0) > threshold, axis=0)
        if self.fixed_receivers is None:
            self.receiver.fill(-1)
            cells = np.flatnonzero(valid)
            self.receiver[cells] = target[selected[cells], cells]
            self.receiver[terrain.river.ravel()] = terrain.river_receivers[terrain.river]
            self.receiver[terrain.lake.ravel()] = terrain.lake_receivers[terrain.lake]
        else:
            self.receiver[:] = self.fixed_receivers
            cells = np.flatnonzero((self.receiver >= 0) & ~terrain.water.ravel())
        if np.any(z[self.receiver[cells]] >= z[cells]):
            raise ValueError("a dry drainage receiver is not downhill on the current surface")
        self.discharge[:] = terrain.rain.ravel() * terrain.dx**2 + terrain.inflow.ravel()
        # Lake and river stages can be equal, so a height sort cannot order
        # their supplied routes. Accumulate on the directed acyclic graph.
        incoming = np.bincount(self.receiver[self.receiver >= 0], minlength=count)
        queue = np.empty(count, dtype=np.int64)
        roots = np.flatnonzero(incoming == 0)
        queue[:len(roots)] = roots
        read, end = 0, len(roots)
        while read < end:
            c = queue[read]
            read += 1
            to = self.receiver[c]
            if to >= 0:
                self.discharge[to] += self.discharge[c]
                incoming[to] -= 1
                if incoming[to] == 0:
                    queue[end] = to
                    end += 1
        if end != count:
            raise RuntimeError("combined drainage contains a cycle")
        return queue[::-1]

    def advance(self, dt):
        if not np.isfinite(dt) or dt <= 0:
            raise ValueError("step duration must be finite and positive")
        terrain = self.terrain
        scale = self.diffusivity * dt / terrain.dx**2
        if scale > .25:
            raise ValueError("diffusion step is unstable at this spacing")
        previous = self.height
        self.height = previous + dt * terrain.uplift
        if not np.isfinite(self.height).all():
            self.height = previous
            raise ValueError("uplift produced nonfinite terrain")
        try:
            # Routing and incision must see the bounded surface itself, not
            # an overshot uplift that would only be clipped after erosion.
            terrain.constrain(self.height)
            order = self.route()
        except Exception:
            self.height = previous
            raise
        cols, dx = terrain.base.shape[1], terrain.dx
        old = self.height.ravel()
        new = old.copy()
        water, level = terrain.water.ravel(), terrain.level.ravel()
        rock = terrain.erodibility.ravel()
        for c in order:
            to = self.receiver[c]
            if to < 0 or not terrain.active.ravel()[c]:
                continue
            y, x = divmod(int(c), cols)
            ty, tx = divmod(int(to), cols)
            distance = dx * np.hypot(y - ty, x - tx)
            downstream = level[to] if water[to] else new[to]
            factor = self.incision * rock[c] * np.sqrt(self.discharge[c]) * dt / distance
            new[c] = min(old[c], (old[c] + factor * downstream) / (1. + factor))
        height = new.reshape(terrain.base.shape)
        # Sediment supply is only the fluvial incision. Creep below is a
        # separate redistribution and must not be counted a second time.
        if self.sediment is not None:
            np.maximum(height, terrain.floor, out=height, where=terrain.active)
            eroded_m3 = np.maximum(old.reshape(terrain.base.shape)-height, 0.) * dx**2
        surface = np.where(terrain.water, terrain.level, height)
        laplacian = (np.roll(surface, 1, axis=0) + np.roll(surface, -1, axis=0) +
                     np.roll(surface, 1, axis=1) + np.roll(surface, -1, axis=1) - 4. * surface)
        height[terrain.active] += scale * laplacian[terrain.active]
        terrain.constrain(height)
        if not np.isfinite(height).all():
            self.height = previous
            raise ValueError("erosion produced nonfinite terrain")
        if self.sediment is not None:
            self.height = height
            try:
                self.route()
                cfg = self.sediment
                delivery = deliver_sediment(height, terrain.water, terrain.level, terrain.active,
                    self.receiver.reshape(terrain.base.shape), self.discharge.reshape(terrain.base.shape),
                    eroded_m3 + self.sediment_held, dx, dt, max_concentration=cfg.max_concentration,
                    reference_slope=cfg.reference_slope, max_deposit_m=cfg.max_deposit_m_per_step,
                    height_ceiling=terrain.ceiling)
            except Exception:
                self.height = previous
                raise
            height = delivery.height
            self.sediment_held = delivery.held_m3
            self.sediment_eroded_m3 += float(eroded_m3.sum())
            self.sediment_deposited_m3 += float(delivery.deposited_m3.sum())
            self.sediment_exported_m3 += delivery.exported_m3
        self.height = height
