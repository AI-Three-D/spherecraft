"""The lab's record of a run: what the simulation did through time, not only where it ended.

A Recorder is handed to lem.evolve (recorder=...). Every step it reads the per-process height changes, the ice and
the lakes, and keeps:

- a time series of scalars (ice area and how far towards the equator it reaches, lake share, erosion by process);
- frames every `every` steps: the ice and lake masks (bit-packed), for pictures of ice ages and of lakes coming and
  going;
- cumulative maps: erosion by process (fluvial, glacial, lateral, threshold hillslopes, diffusion), deposition, how
  long each node lay under ice and under a lake, when it was last under ice (so the time since deglaciation);
- the heights just before the final conditioning (fill_shallow): the lakes the simulation made, before any rule
  removed some of them.

It never changes the state: a run with a recorder gives the same heights as one without (tested on L0 t18c).
"""
from __future__ import annotations

import json
import os

import numpy as np

PROCESSES = ("fluvial", "glacial", "lateral", "threshold", "diffusion")


class Recorder:
    def __init__(self, g, t_frac0=0.0, history_years=20e6, every=10, sea=-50.0):
        """g: the level's graph. t_frac0: where the level's run begins in the planet's history (0 for L0).
        history_years: the planet's whole history (L0's run length). every: steps between frames."""
        n = g.n
        self.n = n
        self.area = np.asarray(g.area, np.float64)
        d = g.xyz / np.linalg.norm(g.xyz, axis=1, keepdims=True)
        self.lat = np.degrees(np.arcsin(np.clip(d[:, 1], -1.0, 1.0)))
        self.t0 = float(t_frac0 or 0.0)
        self.hist = float(history_years)
        self.every = int(every)
        self.sea = sea
        self.series = []
        self.frames = {"t_myr": [], "ice": [], "lake": [], "warm_ice": [], "ice_H": []}
        f32 = lambda: np.zeros(n, np.float32)
        self.ero = {k: f32() for k in PROCESSES}
        self.deposit = f32()
        self.till = f32()            # debris the ice left (till, moraines), m
        self.ice_H_max = f32()       # thickest ice over the run, m
        self.ub_max = f32()          # fastest sliding (step means), m/yr
        self.ice_years = f32()
        self.warm_ice_years = f32()
        self.lake_years = f32()
        self.ice_last_myr = np.full(n, np.nan, np.float32)
        self.ice_first_myr = np.full(n, np.nan, np.float32)
        self.h_prefill = None
        self._last_step = None

    def t_myr(self, t_sim, t_total):
        """Time in the planet's history (Myr from its start) at a point t_sim of this level's run."""
        g = self.t0 + min(t_sim / t_total, 1.0) * (1.0 - self.t0)
        return g * self.hist / 1e6

    def step(self, step, t_sim, dt, t_total, rec):
        free = rec["free"]
        land = free
        a = self.area
        t_end = self.t_myr(t_sim + dt, t_total)
        # erosion by process (m, positive = removed)
        dh = rec.get("dh_spl")
        if dh is not None:
            ero = np.maximum(-dh, 0.0)
            self.deposit += np.maximum(dh, 0.0).astype(np.float32)
            aw, ae = rec["aeff_water"], rec["aeff"]
            share = np.where(ae > aw, 1.0 - (aw / np.maximum(ae, 1e-30)) ** rec["m"], 0.0)
            self.ero["glacial"] += (ero * share).astype(np.float32)
            self.ero["fluvial"] += (ero * (1.0 - share)).astype(np.float32)
        if "dh_glacial" in rec:          # the ice model's own erosion (ice.IceModel)
            self.ero["glacial"] += np.maximum(-rec["dh_glacial"], 0.0).astype(np.float32)
            self.till += rec["dh_till"].astype(np.float32)
        for key, name in (("dh_lateral", "lateral"), ("dh_threshold", "threshold")):
            if key in rec:
                self.ero[name] += np.maximum(-rec[key], 0.0).astype(np.float32)
        if "dh_diffusion" in rec:
            self.ero["diffusion"] += (-rec["dh_diffusion"]).astype(np.float32)
        # ice: where ice flows (flux > 0), and where it is warm at its bed (it erodes)
        q_ice = rec.get("ice_flux")
        H = rec.get("ice_H")
        if H is not None:                # ice thickness as a state: cover over the step, warm-based share of it
            cov = np.asarray(rec["ice_cover"]) * free
            ice = (cov >= 0.5)
            warm = ice & (rec["ice_warm"] > 0.5)
            self.ice_years += (cov * dt).astype(np.float32)
            self.warm_ice_years += (cov * np.asarray(rec["ice_warm"]) * dt).astype(np.float32)
            np.maximum(self.ice_H_max, H.astype(np.float32), out=self.ice_H_max)
            np.maximum(self.ub_max, rec["ice_ub"].astype(np.float32), out=self.ub_max)
        elif q_ice is not None:
            ice = (q_ice > 0) & free
            warm = ice & (rec["ice_warm"] > 0.5)
            self.ice_years[ice] += dt
            self.warm_ice_years[warm] += dt
        else:
            ice = np.zeros(self.n, bool)
            warm = ice
            self.ice_years[ice] += dt
            self.warm_ice_years[warm] += dt
        self.ice_last_myr[ice] = t_end
        first = ice & np.isnan(self.ice_first_myr)
        self.ice_first_myr[first] = t_end
        lake = (np.asarray(rec["lake"]) > 0) & free
        self.lake_years[lake] += dt
        la = a[land].sum()
        ice_lat = self.lat[ice]
        rec_s = {
            "step": int(step), "t_myr": round(t_end, 4), "dt": float(dt),
            "ice_land_frac": float(a[ice].sum() / la) if la > 0 else 0.0,
            "warm_ice_land_frac": float(a[warm].sum() / la) if la > 0 else 0.0,
            "lake_land_frac": float(a[lake].sum() / la) if la > 0 else 0.0,
            # how far the ice reaches towards the equator in each hemisphere (smallest |latitude| holding ice, 1st
            # percentile so a lone high peak does not count)
            "ice_eq_limit_n": float(np.percentile(ice_lat[ice_lat > 0], 1)) if np.any(ice_lat > 0) else None,
            "ice_eq_limit_s": float(-np.percentile(-ice_lat[ice_lat < 0], 1)) if np.any(ice_lat < 0) else None,
            "mean_h_land": float(np.average(rec["h"][land], weights=a[land])) if la > 0 else 0.0,
        }
        if dh is not None:
            rec_s["fluvial_glacial_km3"] = float(np.sum(np.maximum(-dh, 0.0) * a) / 1e9)
        if H is not None:
            rec_s["ice_volume_km3"] = float(np.sum(H * a) / 1e9)
            rec_s["ice_H_max"] = float(H.max())
            rec_s["glacial_km3"] = float(np.sum(np.maximum(-rec["dh_glacial"], 0.0) * a) / 1e9)
            rec_s["till_km3"] = float(np.sum(rec["dh_till"] * a) / 1e9)
            ub = rec["ice_ub"][ice]
            rec_s["ub_p90"] = float(np.percentile(ub, 90)) if ub.size else 0.0
        self.series.append(rec_s)
        Hf = None if H is None else H.astype(np.float16)
        if step % self.every == 0:
            self._frame(t_end, ice, lake, warm, Hf)
        self._last = (t_end, ice, lake, warm, Hf)
        self._last_step = step

    def _frame(self, t, ice, lake, warm, H=None):
        self.frames["t_myr"].append(t)
        self.frames["ice"].append(np.packbits(ice))
        self.frames["lake"].append(np.packbits(lake))
        self.frames["warm_ice"].append(np.packbits(warm))
        if H is not None:
            self.frames["ice_H"].append(H)

    def prefill(self, h):
        self.h_prefill = np.asarray(h, np.float64).copy()

    def save(self, out_dir):
        if self._last_step is not None and (not self.frames["t_myr"] or self.frames["t_myr"][-1] != self._last[0]):
            self._frame(*self._last)
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "lab_series.json"), "w") as f:
            json.dump({"t_frac0": self.t0, "history_years": self.hist, "every": self.every, "series": self.series}, f)
        np.savez_compressed(os.path.join(out_dir, "lab_frames.npz"), n=self.n,
                            t_myr=np.array(self.frames["t_myr"], np.float32),
                            ice=np.array(self.frames["ice"]), lake=np.array(self.frames["lake"]),
                            warm_ice=np.array(self.frames["warm_ice"]),
                            ice_H=np.array(self.frames["ice_H"]) if self.frames["ice_H"] else np.zeros((0, self.n),
                                                                                                      np.float16))
        for k, v in self.ero.items():
            np.save(os.path.join(out_dir, f"lab_ero_{k}.npy"), v)
        np.save(os.path.join(out_dir, "lab_deposit.npy"), self.deposit)
        np.save(os.path.join(out_dir, "lab_till.npy"), self.till)
        np.save(os.path.join(out_dir, "lab_ice_H_max.npy"), self.ice_H_max)
        np.save(os.path.join(out_dir, "lab_ub_max.npy"), self.ub_max)
        np.save(os.path.join(out_dir, "lab_ice_years.npy"), self.ice_years)
        np.save(os.path.join(out_dir, "lab_warm_ice_years.npy"), self.warm_ice_years)
        np.save(os.path.join(out_dir, "lab_lake_years.npy"), self.lake_years)
        np.save(os.path.join(out_dir, "lab_ice_last_myr.npy"), self.ice_last_myr)
        np.save(os.path.join(out_dir, "lab_ice_first_myr.npy"), self.ice_first_myr)
        if self.h_prefill is not None:
            np.save(os.path.join(out_dir, "lab_h_prefill.npy"), self.h_prefill.astype(np.float32))


def load_frames(level_dir):
    z = np.load(os.path.join(level_dir, "lab_frames.npz"))
    n = int(z["n"])
    unpack = lambda a: np.unpackbits(a, axis=1, count=n).astype(bool)
    return z["t_myr"], unpack(z["ice"]), unpack(z["lake"]), unpack(z["warm_ice"])


def load_series(level_dir):
    with open(os.path.join(level_dir, "lab_series.json")) as f:
        return json.load(f)
