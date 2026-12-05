"""Metric centreline controls for the spawn floodplain."""
import numpy as np
from scipy.integrate import cumulative_trapezoid
from scipy.interpolate import CubicHermiteSpline
from scipy.ndimage import gaussian_filter1d, map_coordinates
from scipy.signal import lfilter
from scipy.spatial import cKDTree

from trunk_floor import smootherstep


def length(line):
    return np.r_[0., np.cumsum(np.linalg.norm(np.diff(line, axis=0), axis=1))]


def rescale(line, coordinates):
    distance = length(line)
    return np.column_stack([np.interp(coordinates * distance[-1], distance, a) for a in line.T])


def red_field(s, scale, seed):
    generator = np.random.default_rng(seed)
    terms = []
    for factor in (.45, .9, 1.8, 3.6, 7.2):
        x = np.arange(-2, int(np.ceil(s[-1] / (scale * factor))) + 3) * scale * factor
        terms.append(np.interp(s, x, generator.normal(0, 1., len(x))))
    return np.tanh(np.sum(terms, axis=0) / np.sqrt(len(terms)))


def kinoshita(s, width, room, mask, seed=67):
    ds = np.median(np.diff(s))
    metre = float(np.median(width))
    variance = red_field(s, 15.*metre, seed)
    occupation = red_field(s, 27.*metre, seed + 19)
    skew = red_field(s, 19.*metre, seed + 28)
    wavelength = width * (15.9 + 7.8*variance + 3.4*(1.-room))
    phase = 2*np.pi*cumulative_trapezoid(1/wavelength, s, initial=0.)
    amplitudes = (.90 + .48*occupation) * room
    theta = amplitudes * np.sin(phase) + amplitudes**3 * ((.22*skew+.14)*np.cos(3*phase) - .025*np.sin(3*phase))
    displacement = cumulative_trapezoid(np.sin(theta), s, initial=0.)
    displacement -= gaussian_filter1d(displacement, 7.8*metre/ds, mode="nearest")
    return displacement * mask


def alluvial_bends(s, width, room, mask, bias, seed=142, *, bend_span=10.2, upstream_skew=0., maturity_bias=0.):
    """Lay out individual bend lobes in units of the local channel width."""
    units = cumulative_trapezoid(1 / width, s, initial=0.)
    generator = np.random.default_rng(seed)
    offset = np.zeros_like(s)
    begin, side = 0., -1
    while begin < units[-1]:
        # Some bends are subdued or only partly developed. A cluster of
        # migrating bends can pass into a straight reach at a resistant bank.
        span = bend_span * np.clip(generator.lognormal(0, .26), .59, 1.66)
        end = begin + span
        use = (units >= begin) & (units < end)
        if np.any(use):
            local = (units[use] - begin) / span
            skew = np.clip(upstream_skew + .18 * generator.normal() + .18 * bias[use].mean(), -.36, .32)
            shifted = local + 4 * skew * local * (1 - local)
            shape = np.maximum(np.sin(np.pi * shifted), 0.)**2
            maturity = generator.beta(2.2, 1.75)
            # Mature bends occupy more of the alluvial belt. Confinement
            # below still limits their growth on narrow or steep reaches.
            amplitude = .38 + .98 * maturity + maturity_bias * (.54 - .40 * maturity)
            scale = amplitude * (span / bend_span)**(.60 - .27 * maturity_bias)
            offset[use] = side * width[use] * scale * shape
        begin, side = end, -side
    ds = np.median(np.diff(s))
    offset = gaussian_filter1d(offset, .28*np.median(width)/ds, mode="nearest")
    return offset * room * mask


def continuous_bends(s, width, room, mask, bias, *, bend_span, upstream_skew, reach_variation=0.):
    """Connect variable bends through shared tangents at their inflections."""
    units = cumulative_trapezoid(1 / width, s, initial=0.)
    rng = np.random.default_rng(142)
    occupation = red_field(units, 93., 701) if reach_variation else None
    wavelength = red_field(units, 115., 929) if reach_variation else None
    starts, crests, scales = [0.], [], []
    while starts[-1] < units[-1]:
        first = starts[-1]
        span = .50*bend_span * np.clip(rng.lognormal(0, .29 - .07*reach_variation), .57, 1.74)
        if wavelength is not None:
            span *= np.exp(.42*reach_variation*np.interp(first, units, wavelength))
        local_bias = np.interp(first + .5*span, units, bias)
        advance = np.clip(.5 - .52*upstream_skew + .11*rng.normal() + .08*local_bias, .28, .72)
        crests.append(first + span*advance)
        amplitude = .61 + 1.22*rng.beta(2.1, 1.9)
        if occupation is not None:
            amplitude *= 1. + .72*reach_variation*np.interp(first + .5*span, units, occupation)
        scales.append(amplitude)
        starts.append(first + span)
    crest = np.asarray(crests)
    start = np.asarray(starts)
    amplitude = np.asarray(scales)
    side = np.where(np.arange(len(crest)) % 2, 1., -1.)
    from_crest = start[1:] - crest
    to_crest = crest - start[:-1]
    slope = np.zeros_like(start)
    left = amplitude[:-1] / from_crest[:-1]
    right = amplitude[1:] / to_crest[1:]
    slope[1:-1] = side[1:] * (2.8*left*right/(left+right))
    position = np.empty(len(start)+len(crest))
    position[::2], position[1::2] = start, crest
    value = np.zeros_like(position)
    value[1::2] = side * amplitude
    tangent = np.zeros_like(position)
    tangent[::2] = slope
    offset = CubicHermiteSpline(position, value, tangent)(units)
    return offset * width * room * mask


def source_curvature(s, width, room, mask, reference):
    with np.load(reference) as reference_data:
        centre = reference_data["centre"]
        source_width = float(np.median(reference_data["width"]))
    at = length(centre)
    old_tangent = np.gradient(centre, at, axis=0)
    theta = np.unwrap(np.arctan2(old_tangent[:, 0], old_tangent[:, 1]))
    pitch = np.median(np.diff(at))
    short = gaussian_filter1d(theta, max(1., source_width*.38/pitch), mode="nearest")
    drift = gaussian_filter1d(theta, max(2., source_width*8.1/pitch), mode="nearest")
    anomaly = np.clip(short - drift, -1.45, 1.45)
    t = cumulative_trapezoid(source_width / width, s, initial=0.)
    # Reflection continues the observed library without a jump in tangent.
    trial = (t + .034 * at[-1]) % (2 * at[-1])
    trial = np.minimum(trial, 2 * at[-1] - trial)
    angle = np.interp(trial, at, anomaly)
    offset = cumulative_trapezoid(np.sin(angle * room), s, initial=0.)
    offset -= gaussian_filter1d(offset, 10*np.median(width)/np.median(np.diff(s)), mode="nearest")
    return offset * mask


def howard_knutson(axis, s, width, allowance, room, bias, mask, years=3600):
    """Curvature-driven bank migration with neck cutoffs at fixed metric pitch."""
    samples = max(4, round(s[-1] / 4.) + 1)
    origin = np.linspace(0, 1, samples)
    reference = rescale(axis, origin)
    tree = cKDTree(reference)
    w = np.interp(origin, s/s[-1], width)
    erodibility = np.interp(origin, s/s[-1], room * mask)
    rock_bias = np.interp(origin, s/s[-1], bias)
    available = np.interp(origin, s/s[-1], allowance)
    dx = 4.
    side = np.gradient(reference, axis=0)[:, ::-1] * np.array([1., -1.])
    side /= np.maximum(np.linalg.norm(side, axis=1)[:, None], 1.)
    median_width = np.median(w)
    prior = kinoshita(origin*s[-1], w, erodibility, np.ones_like(origin), seed=733)
    line = reference + side * (prior + .25*rock_bias*w*erodibility)[:, None]
    cutoffs = []
    history = []
    for turn in range(years):
        at = length(line)
        if at[-1] > 1.65 * s[-1]:
            # A growing chain of subwidth oscillations is an unstable
            # migration timestep. Keep the last remeshing checkpoint.
            line = checkpoint
            break
        x = np.linspace(0., 1., max(4, round(at[-1]/dx)+1))
        line = rescale(line, x)
        checkpoint = line.copy()
        pitch = at[-1] / (len(x)-1)
        separation, site = tree.query(line)
        width_here = w[site]
        tangent = np.gradient(line, pitch, axis=0)
        normal = tangent[:, ::-1] * np.array([1., -1.])
        normal /= np.maximum(np.linalg.norm(normal, axis=1)[:, None], 1e-9)
        bend = np.einsum("ij,ij->i", np.gradient(tangent, pitch, axis=0), normal)
        filtered = gaussian_filter1d(bend, max(1., 2.65*median_width/pitch), mode="nearest")
        memory = np.exp(-pitch/(7.8*median_width))
        downstream = lfilter([1-memory], [1, -memory], filtered)
        power = np.maximum(abs(filtered) * width_here * 3, 1.)
        response = 2.08*downstream - .83*filtered + .23*(bend-filtered)
        signal = width_here**2 * response / power**1.5
        limit = np.minimum(available[site], (.96+5.2*erodibility[site])*width_here)
        lateral = np.maximum(0., 1 - separation / np.maximum(1., limit))
        # A longer course gives the floodplain a lower energy gradient.
        # The bend response can still translate laterally at that grade.
        gradient = (s[-1] / at[-1])**3
        displacement = np.clip(signal*.34*gradient, -.38, .38) * erodibility[site] * lateral
        line += displacement[:, None] * normal
        # A small curvature-smoothing step regularizes fluctuations shorter
        # than a bankfull width without selecting a meander wavelength.
        line += .16 * (gaussian_filter1d(line, .21*np.median(w)/pitch, axis=0) - line)
        line[[0,-1]] = axis[[0,-1]]
        if turn % 20 == 19:
            probes = line[::4]
            close = cKDTree(probes).query_pairs(1.16*float(median_width), output_type="ndarray") * 4
            if close.size:
                local = close[(close[:, 1]-close[:, 0])*pitch > 5.7*median_width]
                if local.size:
                    i, j = local[np.argmax(local[:, 1]-local[:, 0])]
                    if i > 12 and j < len(line)-12:
                        cutoffs.append(line[i:j+1].copy())
                        line = np.concatenate((line[:i+1], line[j:]))
        if turn > 0 and turn % max(1, years // 12) == 0:
            history.append(line[::2].copy())
    return rescale(line, s / s[-1]), cutoffs, history


def migration_landforms(terrain, ground, river, evolution):
    """Keep plausible cutoffs as oxbows and retain low ridges on former point bars."""
    tree = cKDTree(river["path"])
    w, grade, stage = (river[key] for key in ("half_water", "grade", "stage"))
    dx = terrain.dx
    half = (len(ground) - 1) / 2
    oxbows = []
    for loop in evolution["cutoffs"]:
        distance, near = tree.query(loop)
        index = (loop/dx + half).T
        bed = map_coordinates(ground, index, order=1)
        wet = map_coordinates(terrain.water, index, order=0)
        valid = (distance > 2.5*w[near] + 8.) & (abs(grade[near]) < .018) & ~wet
        split = np.flatnonzero(np.diff(np.r_[False, valid, False])).reshape(-1, 2)
        for a, b in split:
            target = float(np.min(stage[near[a:b]]) + .11)
            if b - a < 10 or np.max(bed[a:b]-target) > 6:
                continue
            path = loop[a:b]
            arc = length(path)
            if arc[-1] < max(60, 5*np.median(w[near[a:b]])):
                continue
            width = .74 * w[near[a:b]]
            plug = smootherstep(np.minimum(arc, arc[-1]-arc)/np.maximum(2*width, 6))
            oxbows.append({"path": path, "stage": np.full(len(path), target), "depth": .8*plug,
                           "half_water": np.maximum(.8, width*plug), "q": np.zeros(len(path)),
                           "oxbow": True})
    yy, xx = np.indices(ground.shape)
    points = (np.column_stack((yy.ravel(), xx.ravel())) - half) * dx
    distance, near = tree.query(points, distance_upper_bound=170.)
    ids = np.flatnonzero(np.isfinite(distance) & terrain.active.ravel())
    k = near[ids]
    dry = (distance[ids] > w[k] + 12.) & (grade[k] < .009) & (abs(ground.ravel()[ids]-stage[k]) < 5.)
    ids = ids[dry]
    bars = np.zeros(len(ids))
    # The archived inner-bank trajectories give the positions of deposits.
    for snapshot in evolution["history"][::2]:
        tangent = np.gradient(snapshot, axis=0)
        tangent /= np.maximum(np.linalg.norm(tangent, axis=1)[:,None], 1e-8)
        normal = tangent[:, ::-1] * np.array([1., -1.])
        curvature = np.einsum("ij,ij->i", np.gradient(tangent, axis=0), normal)
        _, old_near = tree.query(snapshot)
        inside_bank = snapshot + normal * (np.sign(curvature) * (1.1*w[old_near]))[:,None]
        moved, _ = tree.query(inside_bank)
        bends = (abs(curvature) > .013) & (moved > 1.25*w[old_near])
        if np.count_nonzero(bends) < 3:
            continue
        apart = cKDTree(inside_bank[bends]).query(points[ids])[0]
        bars += .13 * (1 - smootherstep(apart/max(1.7*dx, 18.)))
    thickness = np.zeros(ground.size)
    thickness[ids] = np.minimum(bars, .62)
    return ground + thickness.reshape(ground.shape), oxbows, float(thickness.sum() * dx**2)
