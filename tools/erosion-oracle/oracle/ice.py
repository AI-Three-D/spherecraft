"""Glaciers and ice sheets as a physical layer of the landscape (simulation hydrology P1).

Ice thickness H is a state carried through the run. Within every erosion step the ice is advanced in sub-steps
on the bed of that step:

- mass balance: positive degree-days (PDD) over the year. Monthly temperatures swing about the annual mean by a
  half-range that grows with latitude and distance from the sea (a coast has a mild year, a continental interior a
  harsh one: ice-free tundra where summers are warm, ice caps where they are not). Daily weather scatters about the
  month (sigma). Snow and rain are split by temperature. Melt takes the year's snow first (degree-day factor of
  snow) and then ice (that of ice); part of the snow melt refreezes in the firn (Reeh 1991; the factors of
  Huybrechts 1991). Precipitation is the climate's (cold air is dry: climate.cold_air) with its orographic part, at
  the ice surface, so a growing ice sheet chills and dries its own top.
- flow: the ice is a perfectly plastic body fed by its balance flux. Over its extent the surface rises from the
  margin so that the basal shear stress equals a yield stress (Nye 1952; the method of ice-sheet reconstructions,
  Benn & Hulton 2010, Gowan et al. 2016): low over warm or soft beds (thin lobes), high over cold rock. The balance
  flux (Budd & Warner 1996) carries each node's accumulation down the ice surface and loses its ablation; the ice
  ends where nothing is left. The extent, the surface, the basal state and the balance are iterated together, and
  carried from sub-step to sub-step, so the ice follows its climate with a lag of a few iterations. Ice spreads from
  domes across divides and lowlands, leaves nunataks, and ends where its own balance says. The depth-mean velocity
  is the balance flux over the thickness; Glen's law (rate factor from the ice's temperature, Cuffey & Paterson
  2010) gives the part of it that is deformation, and the rest is sliding, where the bed is at its melting point.
  (A shallow-ice solver, core.ice_step, is in the core and validated against Halfar's dome, but on 1 km
  threshold-steep terrain its implicit steps need time steps far below an erosion step.)
- basal temperature: Robin's (1955) steady column with the vertical advection of accumulation, the geothermal heat
  and the heat the moving ice dissipates at its bed (shear stress x speed), against the pressure-melting point. Thick ice insulates its bed and is warm-based;
  thin cold ice is frozen to it and protects the ground (preserved uplands beside scoured troughs).
- erosion: abrasion and quarrying as K_g u_b^l (sliding speed u_b; l = 1 by default, Herman et al. 2015 found about
  2 at one glacier, global compilations less), scaled by the rock's erodibility. It does not depend on where the
  water would drain, so ice digs below its outlet: overdeepenings, rock basins, fjords. Their depth is limited by
  glaciohydraulic supercooling: where the bed rises against the flow more steeply than about 1.2-1.7 times the ice
  surface falls, the water freezes on and the ice stops deepening the basin (Alley et al. 1998, 2003; Cook & Swift
  2012). Implemented as a lower bound for the bed of every depression the ice digs: lip height - ratio x (the ice
  surface's fall from the node to the lip). Below sea level the ice erodes only while it stays grounded: the bed
  goes no deeper than the depth at which its ice would float (fjords end at the depth their glacier floats).
- debris: the rock the ice erodes, what falls onto it from the walls and what the rivers bring to it travels with
  the ice and melts out where the ice melts (till, moraines at the margin). A share goes on with the meltwater into
  the rivers (outwash), and so does what would raise a moraine above the ice beside it.
- water: under ice the precipitation is held as ice; the melt (snow and ice, less refreezing) runs off where it
  melts, so the meltwater leaves at the glacier's tongue.

Everything is in metres and years: the model has no notion of the planet's size beyond its geometry.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, asdict, field

import numpy as np

from . import climate, core

YEAR_S = 31556952.0
RHO_I = 910.0
RHO_W = 1000.0
RHO_SW = 1028.0
GRAV = 9.81
RG3 = (RHO_I * GRAV) ** 3


@dataclass
class IceParams:
    # flow
    tau_cold: float = 1.5e5         # yield stress of ice frozen to its bed (Pa)
    tau_warm: float = 7.0e4         # ... of ice sliding on rock at its melting point
    tau_soft: float = 2.5e4         # ... of ice on soft wet sediment (lobes; low-profile southern Laurentide lobes)
    soft_sediment_m: float = 5.0    # sediment (alluvium) thickness at which the bed counts as fully soft
    enhancement: float = 3.0        # Glen flow enhancement (ice-age ice with dust and fabric flows faster)
    route_p: float = 1.1            # ice flux split to lower neighbours as slope^p
    extent_iters: int = 4           # extent / surface / balance iterations per sub-step
    dt_max: float = 5000.0          # longest sub-step (years): the climate and the erosion are sampled this often
    cover_m: float = 10.0           # ice at least this thick counts as covering the ground
    min_flux: float = 1.0e3         # balance flux (m^3/yr) below which a node holds no ice
    # mass balance
    ddf_snow: float = 0.003         # melt (m water) per positive degree-day of snow (Huybrechts 1991)
    ddf_ice: float = 0.008          # ... of ice
    refreeze: float = 0.6           # largest share of the snow's melt that refreezes in the firn (Reeh 1991)
    pdd_sigma: float = 4.5          # standard deviation of daily temperature about the monthly mean (C)
    snow_c: float = 0.0             # precipitation is all snow at or below this monthly temperature (C) ...
    rain_c: float = 3.0             # ... and all rain at or above this
    season_equator: float = 2.0     # half the year's temperature range at the equator (C)
    season_pole: float = 26.0       # ... at the pole, fully continental; it grows as |sin lat|^1.5
    season_maritime: float = 0.35   # share of that range on the coast
    continental_scale: float = 0.1  # distance from the sea (fraction of the planet radius) of the sea's influence
    # basal temperature
    geothermal: float = 0.065       # W/m^2
    conductivity: float = 2.1       # W/m/K
    diffusivity: float = 34.7       # m^2/yr (1.1e-6 m^2/s)
    pmp_per_m: float = 8.7e-4       # pressure-melting point lowering (K per m of ice, air-saturated ice)
    warm_band: float = 1.5          # the bed counts as warm over this band below the melting point (K)
    max_shear_heat: float = 0.5     # the shear heating counted at most (W/m^2; 10x the geothermal flux)
    # erosion
    K_g: float = 2.0e-5             # erosion per sliding speed (dimensionless for l = 1): 100 m/yr of sliding
                                    # wears 2 mm/yr, about the Alps' valleys over the Quaternary's ice cover
    l: float = 1.0                  # sliding-speed exponent
    ub_cap: float = 1000.0          # sliding speed counted at most (m/yr)
    rock_exp: float = 0.5           # glacial erodibility as (fluvial erodibility / its mean) ^ rock_exp
    supercool_ratio: float = 1.5    # adverse bed slope over ice-surface slope at which basins stop deepening
    # debris and water
    outwash_share: float = 0.6      # share of the debris reaching melt-out that the meltwater carries on
    till_max_rate: float = 0.005    # melt-out debris left in place at most (m/yr); the rest goes on as outwash
    till_store_m: float = 60.0      # sediment cover (m) above which the ice leaves no more till: thicker cover is
                                    # reworked by the ice and its meltwater (till sheets are tens of metres)
    soft_erosion: float = 5.0       # glacial erodibility of soft sediment relative to rock of reference hardness
    wall_support: float = 1.25      # steepest slope rock walls hold under ice, relative to the open ground's
                                    # (moraines tens of metres high, not kilometres)
    refreeze_warming: float = 26.6  # firn warming by refreezing meltwater (K per m w.e./yr; Reeh 1991)
    subglacial_fluvial: float = 0.2  # fluvial incision under ice relative to open ground

    def to_dict(self):
        return asdict(self)

    @classmethod
    def from_dict(cls, d):
        return cls(**{k: v for k, v in (d or {}).items() if k in cls.__dataclass_fields__})


class StepClimate:
    """Mean temperature offset (C) against today's at a point of the planet's history (fraction 0..1). The default is
    the oracle's: warmer before the ice ages, colder through them (tectonics.DT_PRE_C, DT_QUAT_C from QUATERNARY).
    P2 replaces it with a configurable history."""

    def __init__(self, pre=None, quat=None, start=None):
        from . import tectonics
        self.pre = tectonics.DT_PRE_C if pre is None else pre
        self.quat = tectonics.DT_QUAT_C if quat is None else quat
        self.start = tectonics.QUATERNARY if start is None else start

    def __call__(self, g):
        return self.quat if g >= self.start else self.pre


# ---------------------------------------------------------------------------------------------------------------
# positive degree-days

def _phi(x):
    return np.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def _Phi(x):
    # normal cdf via erf (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7)
    z = np.abs(x) / math.sqrt(2.0)
    t = 1.0 / (1.0 + 0.3275911 * z)
    y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t \
        * np.exp(-z * z)
    return 0.5 * (1.0 + np.sign(x) * y)


class PDDTable:
    """Yearly positive degree-days and snow share of a year with mean T and seasonal half-range A, monthly
    temperatures T + A cos(phase) with daily scatter sigma; tabulated on (T, A) and read bilinearly."""

    def __init__(self, sigma, snow_c, rain_c, t_lo=-70.0, t_hi=45.0, dt=0.25, a_hi=40.0, da=0.5):
        self.t0, self.dtt, self.a0, self.da = t_lo, dt, 0.0, da
        T = np.arange(t_lo, t_hi + dt, dt)
        A = np.arange(0.0, a_hi + da, da)
        ph = np.cos(2.0 * math.pi * (np.arange(12) + 0.5) / 12.0)
        Tm = T[:, None, None] + A[None, :, None] * ph[None, None, :]
        x = Tm / sigma
        pdd = (365.2425 / 12.0) * (Tm * _Phi(x) + sigma * _phi(x))
        snow = np.clip((rain_c - Tm) / (rain_c - snow_c), 0.0, 1.0)
        self.pdd = pdd.sum(-1)
        self.snow = snow.mean(-1)
        self.nT, self.nA = T.size, A.size

    def __call__(self, T, A):
        fi = np.clip((T - self.t0) / self.dtt, 0.0, self.nT - 1.001)
        fj = np.clip((A - self.a0) / self.da, 0.0, self.nA - 1.001)
        i = fi.astype(np.int64)
        j = fj.astype(np.int64)
        u = fi - i
        v = fj - j
        out = []
        for tab in (self.pdd, self.snow):
            a = tab[i, j] * (1 - v) + tab[i, j + 1] * v
            b = tab[i + 1, j] * (1 - v) + tab[i + 1, j + 1] * v
            out.append(a * (1 - u) + b * u)
        return out


def rate_factor(t_rel):
    """Glen's A (Pa^-3 s^-1) at temperature t_rel (C relative to the pressure-melting point), Cuffey & Paterson
    (2010): 3.5e-25 at -10 C, activation 60 kJ/mol below -10 C and 115 kJ/mol above."""
    T = 273.15 + np.minimum(t_rel, 0.0)
    Q = np.where(T < 263.15, 6.0e4, 1.15e5)
    return 3.5e-25 * np.exp(-Q / 8.314 * (1.0 / T - 1.0 / 263.15))


def _smooth(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _erf(x):
    return 2.0 * _Phi(np.asarray(x) * math.sqrt(2.0)) - 1.0


@dataclass
class IceStepOut:
    H: np.ndarray            # ice thickness at the end of the step (m)
    erosion: np.ndarray      # bed lowered by the ice over the step (m, after the supercooling limit)
    till: np.ndarray         # debris melted out and left on the ground over the step (m)
    outwash: np.ndarray      # debris handed to the meltwater (m^3/yr, mean over the step)
    melt: np.ndarray         # meltwater (m^3/yr water, mean over the step)
    cover: np.ndarray        # share of the step the node was under ice
    warm: np.ndarray         # time-mean warm-based share under ice (0..1)
    ub: np.ndarray           # time-mean sliding speed (m/yr)
    qnode: np.ndarray        # ice flux leaving the node at the end of the step (m^3/yr)
    balance: np.ndarray      # mass balance at the end of the step (m ice/yr)
    info: dict = field(default_factory=dict)


class IceModel:
    """Ice over the evolving surface of one level.

    g, temp, hum, h_ref: the graph and the game's climate (temperature and humidity at the game's ground h_ref).
    fixed: nodes whose ice surface is imposed (the sea: none, ice reaching it calves; a window's rim: its parent's).
    continentality: 0 on the coast .. 1 far inland (default from the sea mask of this graph).
    t0: where this level's run begins in the planet's history (0..1); climate_fn: callable(history fraction) -> C.
    hfix_fn: callable(t_frac of this run) -> (thickness, ice flux m^3/yr entering) on the fixed nodes (a window's
    rim), default none. H0: thickness to start from (a child level starts from its parent's ice). sea_level: the bed
    below it erodes only while the ice on it is grounded (default: no such limit)."""

    def __init__(self, g, temp, hum, h_ref, fixed, ocean, params: IceParams | None = None, t0=0.0, climate_fn=None,
                 continentality=None, hfix_fn=None, H0=None, radius=None, sea_level=None):
        self.g = g
        self.P = params or IceParams()
        self.temp = np.asarray(temp, np.float64)
        self.hum = np.asarray(hum, np.float64)
        self.h_ref = np.asarray(h_ref, np.float64)
        self.fixed = np.asarray(fixed, np.uint8)
        self.ocean = np.asarray(ocean, bool)
        self.t0 = float(t0 or 0.0)
        self.climate = climate_fn or StepClimate()
        self.hfix_fn = hfix_fn
        self.sea_level = sea_level
        R = radius if radius is not None else float(np.linalg.norm(g.xyz, axis=1).mean())
        self.lat = np.arcsin(np.clip(g.xyz[:, 1] / np.linalg.norm(g.xyz, axis=1), -1.0, 1.0))
        if continentality is None:
            continentality = self.continentality(g, ocean, self.P.continental_scale * R)
        self.cont = np.asarray(continentality, np.float64)
        P = self.P
        self.amp = (P.season_equator + (P.season_pole - P.season_equator) * np.abs(np.sin(self.lat)) ** 1.5) \
            * (P.season_maritime + (1.0 - P.season_maritime) * self.cont)
        self.pdd = PDDTable(P.pdd_sigma, P.snow_c, P.rain_c)
        self.width = np.sqrt(g.area)
        self.H = np.zeros(g.n) if H0 is None else np.where(self.fixed == 1, 0.0, np.maximum(H0, 0.0))
        self.ext = self.H >= P.cover_m
        self.warm = np.zeros(g.n)        # warm-based share of the last iteration
        self.ub = np.zeros(g.n)          # sliding speed at the end of the last sub-step (m/yr)
        self.ud = np.zeros(g.n)          # deformation speed at the end of the last sub-step (m/yr)
        self.thru = np.zeros(g.n)        # balance flux through the node (m^3/yr)
        self.stats = {"substeps": 0, "iters": 0, "cycles": 0, "secs": 0.0, "calved_m3": 0.0}
        self.frame_from = None       # history fraction from which the ice is kept every step (for children)
        self.frames = []

    @staticmethod
    def continentality(g, ocean, scale_m):
        """0 at a straight coast .. 1 far from the sea: 1 - 2 x the share of sea within ~scale_m (screened-Poisson
        low-pass of the sea mask)."""
        if not np.any(ocean):
            return np.ones(g.n)
        f = core.lowpass(g, np.asarray(ocean, np.float64), scale_m, passes=2)
        return np.clip(1.0 - 2.0 * f, 0.0, 1.0)

    # -----------------------------------------------------------------------------------------------------------
    def balance(self, s, dT, idx=None):
        """Mass balance (m ice/yr) on an ice surface s (at the nodes idx, default all), with the parts: (balance,
        accumulation m w.e./yr, melt runoff m w.e./yr, mean annual surface temperature C); sets self.refrozen."""
        P = self.P
        sel = (lambda a: a) if idx is None else (lambda a: a[idx])
        t = sel(self.temp) + dT - climate.LAPSE_C_PER_M * (s - sel(self.h_ref))
        add = np.clip(climate.OROGRAPHIC_M_PER_M * np.maximum(s, 0.0), 0.0, climate.OROGRAPHIC_MAX_M)
        precip = climate.water_balance(t, sel(self.hum), precip_add_m=add, precip_scale=climate.cold_air(t))["P"]
        pdd, snow = self.pdd(t, sel(self.amp))
        acc = precip * snow
        snow_melt = np.minimum(acc, P.ddf_snow * pdd)
        ice_melt = np.maximum(pdd - snow_melt / P.ddf_snow, 0.0) * P.ddf_ice
        refrozen = P.refreeze * snow_melt
        runoff = snow_melt + ice_melt - refrozen
        smb = acc - runoff
        self.refrozen = refrozen
        return smb * (RHO_W / RHO_I), acc, runoff, t

    def basal(self, H, t_surf, acc_ice, tau, ubar):
        """(warm-based share 0..1, column temperature relative to the melting point, C). Robin's steady column with
        the advection of the accumulation, the geothermal heat and the heat the moving ice dissipates near its bed."""
        P = self.P
        # the ice's top: the air's mean, warmed where meltwater refreezes in the firn (latent heat)
        ts = np.minimum(t_surf + P.refreeze_warming * self.refrozen, 0.0)
        # geothermal heat and the work of the basal shear stress on the ice's motion: tau x depth-mean speed,
        # whether the ice slides or shears in its lowest layers (where Glen's law puts nearly all the strain). It
        # does not depend on the bed's state, so the state has one answer (no switch between a frozen bed that
        # does not slide and a sliding one that friction keeps thawed).
        heat = P.geothermal + np.minimum(tau * ubar / YEAR_S, P.max_shear_heat)     # W/m^2
        a = np.maximum(acc_ice, 0.0)
        Hs = np.maximum(H, 1e-3)
        lsc = np.sqrt(2.0 * P.diffusivity * Hs / np.maximum(a, 1e-6))
        adv = (heat / P.conductivity) * (math.sqrt(math.pi) / 2.0) * lsc * _erf(Hs / lsc)
        cond = heat / P.conductivity * Hs
        rise = np.where(a > 1e-3, adv, cond)
        tb = ts + rise
        pmp = -P.pmp_per_m * Hs
        warm = _smooth(pmp - P.warm_band, pmp, tb)
        t_col = 0.5 * ts + 0.5 * np.minimum(tb - pmp, 0.0)     # rough column mean, relative to melting
        return warm, t_col

    def tau(self, warm, soft):
        P = self.P
        t = P.tau_cold + (P.tau_warm - P.tau_cold) * warm
        if soft is not None:
            f = np.clip(soft / P.soft_sediment_m, 0.0, 1.0) * warm
            t = t + (P.tau_soft - t) * f
        return t

    # -----------------------------------------------------------------------------------------------------------
    def advance(self, b, tf0, tf1, dt, erodibility=None, supraglacial=None, soft=None) -> IceStepOut:
        """Ice over the bed b from run fraction tf0 to tf1 (dt years). erodibility: per node, relative (fluvial K over
        its reference). supraglacial: debris (m^3 over the step) falling onto the ice from walls and slopes. soft:
        sediment thickness (m) on the bed."""
        import time
        t_start = time.time()
        g, P = self.g, self.P
        n = g.n
        nsub = max(1, int(math.ceil(dt / P.dt_max - 1e-9)))
        dts = dt / nsub
        erod = np.ones(n) if erodibility is None else np.maximum(np.asarray(erodibility, np.float64), 0.0)
        kg = P.K_g * erod ** P.rock_exp
        if soft is not None:
            # sediment on the bed is quarried and smeared away far more easily than rock
            fs = np.clip(np.asarray(soft, np.float64) / P.soft_sediment_m, 0.0, 1.0)
            kg = kg * (1.0 - fs) + P.K_g * P.soft_erosion * fs
        land = ~self.ocean
        E = np.zeros(n)
        till = np.zeros(n)
        outwash = np.zeros(n)
        melt = np.zeros(n)
        cover = np.zeros(n)
        warm_t = np.zeros(n)
        ub_t = np.zeros(n)
        s_mean = np.zeros(n)
        H_mean = np.zeros(n)
        supra = np.zeros(n) if supraglacial is None else np.asarray(supraglacial, np.float64) / dt
        smb = np.zeros(n)
        out = np.zeros(n)
        for k in range(nsub):
            tf = tf0 + (tf1 - tf0) * (k + 0.5) / nsub
            gfrac = self.t0 + tf * (1.0 - self.t0)
            dT = self.climate(gfrac)
            sfix = None
            rim_in = np.zeros(n)
            if self.hfix_fn is not None:
                hf, qf = self.hfix_fn(tf)
                sfix = b + hf
                rim_in = qf
            ext = self.ext.copy()
            # the domain of this sub-step: the ice, its accumulation area and what its flux can reach
            smb_full, _, _, _ = self.balance(b + self.H, dT)
            dom = core.dilate(g, (ext | (smb_full > 0) | (rim_in > 0)) & land, 8)
            D = np.nonzero(dom)[0]
            Dl = land[D]
            warm = self.warm
            smb = np.zeros(n)
            t_surf = np.zeros(n)
            runoff = np.zeros(n)
            prev = None
            last = False
            for it in range(P.extent_iters):
                tau = self.tau(warm, soft)
                s = core.ice_plastic(g, b, tau, ext & land, self.fixed, sfix)
                H = np.where(ext & land, s - b, 0.0)
                if sfix is not None:
                    H = np.where(self.fixed == 1, np.maximum(sfix - b, 0.0), H)
                smbD, accD, runD, tD = self.balance(s[D], dT, D)
                smb[:] = 0.0
                smb[D] = np.where(Dl, smbD, 0.0)
                runoff[D] = runD
                t_surf[D] = tD
                src = np.maximum(smb, 0.0) * g.area + rim_in
                loss = np.maximum(-smb, 0.0) * g.area
                i_in, out, qslot, order = core.ice_balance(g, s, D, src, loss, P.route_p)
                thru = i_in + src
                ubarD = thru[D] / (np.maximum(H[D], P.cover_m) * self.width[D])
                wD, tcD = self.basal(H[D], t_surf[D], smb[D], tau[D], ubarD)
                warm = np.zeros(n)
                t_col = np.zeros(n)
                warm[D] = wD
                t_col[D] = tcD
                new = (thru > P.min_flux) & land
                self.stats["iters"] += 1
                if last or np.array_equal(new, ext):
                    break
                if prev is not None and np.array_equal(new, prev):
                    # a two-state cycle at the margin (a node whose ice reroutes the flux that feeds it): settle
                    # on the ice of both states, computed once more
                    ext = ext | new
                    last = True
                    self.stats["cycles"] += 1
                    continue
                prev = ext
                ext = new
            self.ext = ext
            self.warm = warm
            self.thru = thru
            # velocity: balance flux over the section; Glen deformation at the yield stress; the rest slides
            Hs = np.maximum(H, P.cover_m)
            ubar = thru / (Hs * self.width)
            ud = 0.4 * P.enhancement * rate_factor(t_col) * tau ** 3 * Hs * YEAR_S
            ub = np.where(H > 0.0, warm * np.clip(ubar - ud, 0.0, P.ub_cap), 0.0)
            self.ub = ub
            self.ud = np.where(H > 0.0, np.minimum(ud, ubar), 0.0)
            e_rate = np.where(H > 0.0, kg * ub ** P.l, 0.0)                    # m/yr
            on = H >= P.cover_m
            E += e_rate * dts
            cover += on * (dts / dt)
            warm_t += warm * on * (dts / dt)
            ub_t += ub * (dts / dt)
            s_mean += s * (dts / dt)
            H_mean += H * (dts / dt)
            # debris: eroded rock and what falls on the ice, carried and melted out where the ice melts
            dsrc = e_rate * g.area + np.where(H > 0.0, supra, 0.0)
            if np.any(dsrc > 0):
                dep, lost = core.ice_debris(g, s, qslot, src, self.fixed | self.ocean, dsrc, order, inflow=i_in)
                keep = np.minimum((1.0 - P.outwash_share) * dep, P.till_max_rate * g.area)
                till += keep * dts / g.area
                outwash += (dep - keep) * (dts / dt)
            # meltwater (m^3/yr water): the ice consumed at each node, and the snow melt on the ice
            consumed = np.maximum(thru - out, 0.0) * (RHO_I / RHO_W)
            melt += np.where(land, consumed, 0.0) * (dts / dt)
            self.stats["calved_m3"] += float(np.sum(i_in[self.ocean])) * dts
            self.stats["substeps"] += 1
        self.H = H
        g_end = self.t0 + min(tf1, 1.0) * (1.0 - self.t0)
        if self.frame_from is not None and g_end >= self.frame_from - 1e-9:
            self.frames.append((g_end, H.astype(np.float16), thru.astype(np.float32)))
        # a moraine grows no higher than the ice that builds it: till at most up to the highest ice surface
        # beside it; the rest goes on with the meltwater
        smax = np.maximum.reduceat(s_mean[g.nbr], g.off[:-1])
        room = np.maximum(np.maximum(smax, s_mean) - b, 0.0)
        if soft is not None:     # and no till where the sediment cover is already as thick as the ice keeps it
            room = np.minimum(room, np.maximum(P.till_store_m - np.asarray(soft, np.float64), 0.0))
        excess = np.maximum(till - room, 0.0)
        till -= excess
        outwash += excess * g.area / dt
        E = self.supercool_limit(b, E, s_mean)
        if self.sea_level is not None:
            # grounded ice only: the bed no deeper than where the step's mean thickness would float
            bmin = self.sea_level - (RHO_I / RHO_SW) * H_mean
            E = np.minimum(E, np.maximum(b - bmin, 0.0))
        self.stats["secs"] += time.time() - t_start
        return IceStepOut(H=H.copy(), erosion=E, till=till, outwash=outwash, melt=melt, cover=cover,
                          warm=np.where(cover > 0, warm_t / np.maximum(cover, 1e-12), 0.0), ub=ub_t, qnode=thru,
                          balance=smb, info={"nsub": nsub})

    def supercool_limit(self, b, E, s, passes=2):
        """Limit the step's glacial erosion E so that no depression the ice digs is deeper below its lip than
        supercool_ratio x the ice surface's fall from the node to the lip (time-mean surface s)."""
        if not np.any(E > 0):
            return E
        r = self.P.supercool_ratio
        status = self.fixed
        Elim = E.copy()
        for _ in range(passes):
            b1 = b - Elim
            hf, parent = core.flood(self.g, b1, status)
            lake = hf > b1 + 1e-6
            if not lake.any():
                break
            # first ancestor in the flood tree that is not under the depression's level: its lip (pointer doubling)
            lip = np.where(lake & (parent >= 0), parent, np.arange(self.g.n))
            for _ in range(40):
                nxt = lip[lip]
                if np.array_equal(nxt, lip):
                    break
                lip = nxt
            fall = np.maximum(s - s[lip], 0.0)
            bmin = hf - r * fall
            allowed = np.maximum(b - bmin, 0.0)
            new = np.where(lake & (E > 0), np.minimum(E, allowed), Elim)
            if np.allclose(new, Elim):
                Elim = new
                break
            Elim = new
        return Elim


# ---------------------------------------------------------------------------------------------------------------
# saving, and a child level's ice from its parent's

def save(model: IceModel, out_dir, H_final=None):
    """The ice a level leaves: thickness at the end, the continentality it used, its parameters, and the thickness
    through the part of the history its children run (sparse: only nodes that hold ice in some frame)."""
    import json
    import os
    np.save(os.path.join(out_dir, "ice_H.npy"), (model.H if H_final is None else H_final).astype(np.float32))
    np.save(os.path.join(out_dir, "ice_cont.npy"), model.cont.astype(np.float32))
    if model.frames:
        g = np.array([f[0] for f in model.frames], np.float64)
        data = np.stack([f[1] for f in model.frames])
        flux = np.stack([f[2] for f in model.frames])
        idx = np.nonzero(np.any(data > 0, axis=0))[0].astype(np.int64)
        np.savez_compressed(os.path.join(out_dir, "ice_H_frames.npz"), g=g, idx=idx, H=data[:, idx],
                            Q=flux[:, idx], n=model.g.n, dx=float(np.sqrt(model.g.area.mean())))
    with open(os.path.join(out_dir, "ice_stats.json"), "w") as f:
        json.dump(model.stats, f)


class ParentIce:
    """A child level's ice from its parent's record: the thickness where the child begins (H0), and on the child's
    fixed nodes through its run the parent's thickness and the ice flux it carries there (scaled from the parent's
    cell width to the child's), sampled at the child's node directions d and interpolated in time."""

    def __init__(self, parent, d, fixed, ocean, g0, child_area):
        import os
        z = np.load(os.path.join(parent.dir, "ice_H_frames.npz"))
        self.g = z["g"]
        idx, data, flux, n = z["idx"], z["H"].astype(np.float64), z["Q"].astype(np.float64), int(z["n"])
        dxp = float(z["dx"])
        self.g0 = float(g0)
        fx = np.nonzero(np.asarray(fixed, bool) & ~np.asarray(ocean, bool))[0]
        self.fixed_idx = fx
        self.n = d.shape[0]
        scale = np.sqrt(np.asarray(child_area, np.float64)[fx]) / dxp
        full = np.zeros(n)
        rim = np.zeros((self.g.size, fx.size))
        rimq = np.zeros((self.g.size, fx.size))
        k0 = int(np.argmin(np.abs(self.g - self.g0)))
        self.H0 = np.zeros(self.n)
        for k in range(self.g.size):
            full[:] = 0.0
            full[idx] = data[k]
            if fx.size:
                rim[k] = np.maximum(parent.sample_array(full, d[fx], cubic=False), 0.0)
            if k == k0:
                self.H0 = np.maximum(parent.sample_array(full, d, cubic=False), 0.0)
            if fx.size:
                full[:] = 0.0
                full[idx] = flux[k]
                rimq[k] = np.maximum(parent.sample_array(full, d[fx], cubic=False), 0.0) * scale
        self.rim, self.rimq = rim, rimq
        self.H0[np.asarray(ocean, bool)] = 0.0

    def __call__(self, tf):
        gfrac = self.g0 + tf * (1.0 - self.g0)
        h = np.zeros(self.n)
        q = np.zeros(self.n)
        if self.fixed_idx.size:
            k = np.searchsorted(self.g, gfrac)
            if k <= 0:
                v, w_ = self.rim[0], self.rimq[0]
            elif k >= self.g.size:
                v, w_ = self.rim[-1], self.rimq[-1]
            else:
                w = (gfrac - self.g[k - 1]) / max(self.g[k] - self.g[k - 1], 1e-12)
                v = (1 - w) * self.rim[k - 1] + w * self.rim[k]
                w_ = (1 - w) * self.rimq[k - 1] + w * self.rimq[k]
            h[self.fixed_idx] = v
            q[self.fixed_idx] = w_
        return h, q
