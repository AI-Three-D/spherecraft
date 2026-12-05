# Teacher review: why the spawn gate never closes, and how to finish it

2026-11-29. Reviewed: [EXPLORATION_LOG.md §13](neural_terrain_lab/EXPLORATION_LOG.md#13-spawn-site-visual-gate),
[valley_lab/WATERSHED.md](valley_lab/WATERSHED.md), `tools/valley-lab/oracle/`, `tools/planet-solve/`, the run folder
`/private/tmp/spherecraft-spawn`, and the Codex session log. Nothing in Codex's work was changed. The new checks are
[gate_audit.py](docs/erosion_review/scripts/gate_audit.py) and [ridge_lowpass.py](docs/erosion_review/scripts/ridge_lowpass.py).

Codex: read all of this before you start another run. Section 7 is your brief.

## 1. Summary

- **What has happened since 27 Nov 13:12.** About 57 hours on one site. That is 72 scored candidates, about 400 run
  folders and 284 logs. The target was the spawn gate from Claude's brief of 27 Nov. It has about 22 statistical range
  tests, 7 visual "any one fails" rules and the convergence checks. The brief also said "do not stop to report until
  it passes". The owner has sent "please continue" eight times since.
- **The owner has not seen a candidate since 27 Nov.** The blind-pair page (`valley_lab/spawn.html`) was last
  written on 27 Nov at 20:16. It still shows the sine-wave river.
- **The gate cannot be passed, even by real terrain.** Score each real crop against the range of the other two, and
  it passes only 6/21 (Beni), 4/25 (Madre de Dios) and 10/24 (Huallaga) of the gate's tests (section 3.1).
  - The best candidates already pass 18/22. That is more of the range tests than a fourth real crop would be expected
    to pass.
  - The statistics cannot separate the candidates any further. Only one of them is a robust failure: straight ridges
    (section 3.3).
- **The teacher has also drifted away from being trainable:**
  - it replaces the game's mountain instead of eroding it. The peak falls from 2,886 m to 1,242 m, with changes of up
    to 2,162 m;
  - its fault and fold fields are tied to the window centre, not to world position;
  - it depends on per-site hand fixes;
  - the domain keeps growing toward the sea.

  Even if it passed the gate, a student could not learn it (section 4).
- **The fix.** Stop. Freeze a teacher v1 and show it to the owner. Replace "perfect at one site" with a definition
  of training-ready that can be tested. Fix the two structural problems. Then run the whole pipeline once, end to end,
  before polishing anything further (sections 5–6).
- **This loop is partly Claude's fault.** The 27 Nov gate was never checked against real terrain. "Do not stop until
  it passes" then removed the only stop condition. Codex followed the brief, and the brief was wrong.

## 2. Worth keeping

These results are solid. Carry them forward.

- **One routing authority makes windows seamless.** With a shared reach registry, the 16.4 and 32.8 km windows agree
  to rounding on 263,169 heights, and on all stages and wet coverage. Without it, they disagree by up to 7.52 m in
  stage. This is the most important architectural result of the lab. It confirms the plan's rule: anything wider
  than the reach comes from the level above.
- **Fine-saddle feedback into the planet solve.** The lowland lake spills at 247.2 m at 16 m, 1 km and 0.5 km.
- **The 2 m river-field audit.** It probes cross-sections for wet paths, dry sections and uphill barriers. It is a
  reusable checker for Phase 5.
- **The Phase 1a reference process** (16 m hydraulic grid, 500-year steps).
- **Determinism.** Checkpoints replay to the exact bit (16,641 and 4,225 test heights). The run switches are recorded
  next to the source hashes.
- **Bugs caught and fixed:**
  - lake discharge ×256 from double-counting cell area;
  - strata placed by age × the current uplift rate, which misplaced rock by hundreds of metres under pulsed uplift;
  - a shore budget that damped erosion more than 3 km from lakes.
- **The best massif so far is `fault-corrected-late-debris`**, panel 4 of the
  [board](docs/erosion_review/teacher-loop-board.jpg). It has branching main valleys, not only flutes.
- **Grouped Kinoshita bends** with width-scaled wavelength.
- **The Landlab reach-hydraulics check** of the 2 m bed.

## 3. Why the gate never closes

### 3.1 Real terrain fails it

`spawn_scores.py` passes a metric when the candidate lies between the minimum and maximum of the three crops. The
gate needs all of them to pass. Here is what the three crops measure, from `spawn-graded-references/metrics.json`:

| Metric | Beni | Madre de Dios | Huallaga |
| --- | ---: | ---: | ---: |
| Land under 5° | 61% | 39% | 33% |
| Massif hypsometric integral | .321 | .450 | .351 |
| Front valleys per km | .69 | .44 | .91 |
| Valley width, 0–1 km² | 1,696 m | 832 m | 2,336 m |
| Valley width, 10–40 km² | 480 m | 736 m | 1,408 m |
| Wavelength / width | 14.5 | 10.3 | 11.1 |
| Skew (median) | −.27 | −.00 | −.03 |
| Ridge sinuosity | 1.082 | 1.077 | 1.078 |

Leave-one-out tests each crop against the range of the other two. Real crops pass 20 of 70 tests (29%):

| Held-out crop | Passes |
| --- | ---: |
| Beni | 6 / 21 |
| Madre de Dios | 4 / 25 |
| Huallaga | 10 / 24 |

That is close to the 1/3 you would expect if each metric varied between real places like a random draw.

- A new sample from the same population falls inside the minimum–maximum of three earlier samples with probability
  (n−1)/(n+1) = 1/2.
- A fourth real crop from the Andes front would therefore be expected to fail about half of the 22 tests.
- The chance that it passes all of them is negligible, even allowing for correlation between the metrics.

**A min–max range from three crops describes those three places. It is not the range of real terrain.**

### 3.2 The candidates are already as close as real terrain

| Candidate (latest first) | In range | Failing |
| --- | ---: | --- |
| spawn-outer-sea-linked | 18/23 | sinuosity, ridge, width 0–1, low-gradient wavelength CV and amplitude CV |
| spawn-outer-two-receivers / two-inlets / bank-contacts / fixed-valleys | 18/22 | sinuosity, wavelength/width, ridge, low-gradient amplitude CV |
| spawn-buried-weathered-debris | 15/25 | adds HI, junction angle, wavelength CV |
| spawn-fault-curved-final | 14/24 | adds massif density, widths |

The remaining failures move in and out as other settings change. That is noise-fitting, not progress.

### 3.3 The one robust failure: straight ridges

Ridge sinuosity is nearly the same in all three crops (1.077–1.082). It is the one statistic where the real places
agree with each other.

I tested whether the candidate's 1.00 is only a missing fine band. I block-averaged each surface to 64 m and 128 m,
then measured it again with the same code:

| Surface | 32 m | 64 m | 128 m |
| --- | ---: | ---: | ---: |
| Beni | 1.082 | 1.082 | 1.078 |
| Huallaga | 1.078 | 1.077 | 1.068 |
| Candidate `sharedBedGrade` | 1.000 | 1.000 | 1.000 |

It is not a missing fine band. Real ridges wander at 128 m and above, and the candidate's do not, at any scale. This
is the measured form of the "long parallel gullies" seen in every hillshade. Keep this metric and the owner's eye
for the massif.

### 3.4 The goalposts moved

These definitions changed during the run:
- the massif delineation (a 2.4 km relief envelope);
- the junction statistic (the smaller branch, and a 180 m chord);
- the width transects (censored transects, 96 m sections);
- the low-gradient bend subset (below 0.8% over 900 m);
- the bend support (16 widths).

Each change can move a candidate into range without changing the terrain. For example, trunk sinuosity went from
1.212 to 1.136 by changing the support alone. Some of these were reasonable corrections. Together, they make it
impossible to tell real progress from re-measurement.

### 3.5 No stop rule

"At least three approaches per failure", "say what you'd try next" and "do not stop until it passes" add up to this:
every failure creates two or three new tasks, so the queue only grows. Most of the 45 paragraphs in log §13 end with
"is running", "the next trial" or "remains".

## 4. The teacher is drifting away from being a teacher

A teacher's output must be a function of inputs the game can supply. The cascade must also be able to learn it as a
residual on top of the level above.

### 4.1 It replaces the game's land

On the 16.4 km window (`spawn-fault-debris-cut-budget`):

| | Game land (`proto`) | Candidate (`sharedBedGrade`) |
| --- | ---: | ---: |
| Peak | 2,886 m | 1,242 m |
| 99th percentile | 2,668 m | 1,030 m |
| Change, 5th percentile / maximum magnitude | | −1,068 m / 2,162 m |

The growth runs remove 92–96% of the authored ridge before evolving
([spawn_massif.py:95-97](tools/valley-lab/oracle/spawn_massif.py#L95-L97)). They then regrow it by
`rebound × uplift_relief` ([line 117](tools/valley-lab/oracle/spawn_massif.py#L117)), with rebound at .68 in the
reproduce command. The result is a different mountain.

The plan's rule is that each level adds only its own wavelength band. A 1.6 km change at the scale of the whole
massif breaks that rule. A student that takes the game's land as input would have to learn to delete the authored
mountain.

### 4.2 Its geology is tied to the window

`coordinates()` returns coordinates centred on the window
([forcing.py:16-19](tools/valley-lab/oracle/forcing.py#L16-L19)). `field()` hashes lattice cells in those
coordinates. The zone, fault, transverse and fold fields in `spawn_massif.py` (lines 52-53, 107) therefore move when
the window centre moves.

The overlap tests passed because the windows share a centre and a reach registry. A corpus of windows at other
centres would see different faults at the same world point, and the game has no way to reproduce them.

### 4.3 Per-site hand fixes

These are all fixes for one site:
- the shore survey for lake 6;
- the apron limited near outlet 7;
- a tributary moved 15.45 m by a stage fit;
- a chosen 660 m connection with a 1.47 m sill cut;
- pinning one coarse cell ID;
- picking which planet-solve variant the site inherits.

`watershed_teacher.py` now takes 67 command-line flags. None of the fixes generalise. Every new window would need
the same manual work, so a training corpus is out of reach.

### 4.4 The domain keeps growing

The window grew from 8.2 to 16.4, 24.6 and 32.8 km, and the latest work is a 42.9 km route to the sea with a 92 m
sill. Each larger window exposes a new boundary problem.

The coarse inflow itself is not fixed. Depending on the planet variant, it has been 6.3, 5.85, 0.10, 22.03 and
35.61 m³/s. Where the river leaves the window and reaches the sea is the planet solve's job (plan §6.1, principle 3).
Fix the coarse authority once, globally, and freeze it.

### 4.5 Visual defects that no metric sees

[Board](docs/erosion_review/teacher-loop-board.jpg) ·
[close-up of the lakes](docs/erosion_review/teacher-loop-lake-rings.png)

- **Every lake has a raised ring**, like a crater rim, in all four candidates. Phase 1's checks list "no rims around
  lakes", but the spawn gate's visual list left it out. No candidate has been rejected for it.
- **Flat pale polygons** with hard edges on the right side of panel 4.
- **Radial straight streaks** across the piedmont in all panels.

"Look at the pictures yourself" has to include these.

### 4.6 Operational hazards

- **Disk.** `/private/tmp` holds 71 GB in 173 `spherecraft-*` folders, 62 GB of it in `spherecraft-spawn`. The disk
  is 97% full, with 13 GB free, so a run can die on a full disk.
- **Nothing durable.** macOS empties `/private/tmp` on reboot. That would delete:
  - every run;
  - the oracle Python environment;
  - the reference DEM crops;
  - 32 experiment scripts that exist only there, such as `folded-strata-run.py`.

  The reproduce commands in WATERSHED.md point there too.
- **Nothing is committed.** `valley_lab/`, `tools/valley-lab/` and `tools/planet-solve/` are untracked on `main`.

## 5. What "training standard" should mean

The owner asked for production and training standard. A teacher meets that standard when it can produce a corpus
that a student can learn from. Test these:

| Check | Test | Pass |
| --- | --- | --- |
| **T1 World-anchored** | Two windows with centres 6 km apart, each solved independently, including the regional history | Heights agree in the shared 4 km within the Phase 1a tolerance |
| **T2 Inherits the game's land** | Gaussian low-pass at 2 km of (teacher − game land), excluding the planet solve's valley cuts | 95th percentile of the magnitude below a bound the owner sets (suggest 100 m) |
| **T3 Automatic** | Frozen settings on a warm window never used for tuning, then one cold or arid window | Runs end to end with no per-site flag or manual fix. Report what breaks. |
| **T4 Affordable** | Wall time and peak disk per window | A 50-window corpus fits within tens of hours |
| **T5 Owner's eye** | Blind pairs in `spawn.html`, refreshed | Owner approves |
| **T6 Hard defects** | Existing audits plus a lake-rim check | Zero perched water, zero uphill steps over 4 cm in the 2 m bed, no lake rims, no rock scars, no grid directions |

Keep the terrain statistics as diagnostics, not gates:
- measure them against at least 8 reference crops;
- report a z-score per metric, not a min–max range;
- keep ridge sinuosity, since the real crops agree on it;
- freeze every metric definition from now on. If one must change, re-score every earlier candidate and report both
  versions.

## 6. Plan

Owner default for the decision in section 8: the teacher erodes the game's land (option A).

1. **Stop and secure.**
   - Let the running `folded-strata` job finish or kill it, and start no new variants.
   - Move these out of `/private/tmp` to a durable folder outside the repository:
     - the reference crops;
     - the five candidates named in sections 3.2 and 2;
     - the planet run they used;
     - the 32 scripts, which go into `tools/valley-lab/oracle/experiments/`.
   - List the rest with sizes. Ask the owner before deleting it.
   - Ask the owner to commit the lab to a branch.
2. **Freeze teacher v1 and show it.**
   - Teacher v1 is `fault-corrected-late-debris` with the current watershed and bed settings on the 16.4 km window.
   - Refresh `spawn.html` with v1 and two runners-up, and post the pairs.
   - The owner's eye is the gate from here.
3. **Freeze the coarse authority.**
   - Make one fingerprinted planet run, with fine sills on and cuts capped so that no sea or lake node sits below
     the game's land.
   - Windows take their inflows and stages from it and solve nothing beyond their border.
   - If the route to the sea is wrong, fix it in `tools/planet-solve/` for the whole planet.
   - The largest window is 32.8 km.
4. **World-anchored forcing (T1).** Try three approaches:
   - (a) hash `field()` on world or cube-face coordinates;
   - (b) derive faults, folds and rock zones from the game's own fields (`biomeProvince_d`, `biomeLithology`,
     `tectonicConvergence_d`);
   - (c) move the structural grain into the game's base terrain (`featureTectonicRelief.wgsl.js`), so that the game
     has it as well.

   Measure T1 and the board's look for each.
5. **Keep the authored mountain (T2) and fix the ridges.** Try three approaches:
   - (a) **Closed-loop uplift.** Treat the game's land as the target uplift map. Run in outer iterations. After each
     one, scale uplift by the ratio of the target's 2 km low-pass to the result's, until the result tracks the
     game's land at 2 km and above. Stream power with uplift organises branching networks. This is the authoring
     method of Cordonnier et al. 2016, "Large Scale Terrain Generation from Tectonic Uplift and Fluvial Erosion", and
     Schott et al. 2023.
   - (b) An analytic steady-state stream-power surface built under the game's land (Tzathas et al. 2024), with the
     current late-debris phase on top.
   - (c) Keep the regrown massif, but move its low-pass into the base terrain, which is option B in section 8.

   Measure T2, ridge sinuosity against 1.08, and the board. Remove the lake rims in the same pass. Let the land
   around a lake inherit with the lake, rather than holding a protected disc.
6. **Generalise (T3, T4).**
   - Run the frozen v1 settings, plus whatever steps 4 and 5 adopted, on a second warm window and on the cold lowland.
   - Allow no hand fixes. Report every place that needed one. That list is the real backlog.
7. **Close the loop once.**
   - Train the cheapest possible learner on 10–20 windows of v1. Either a small convolutional net, or the Phase 1
     fixed-reach filter fitted to v1.
   - Put it behind the key in `standalone.html` with RuneVision as the baseline.
   - Its failures show which teacher features matter. Do not polish the teacher further before this exists.

**Separate tracks, each with its own gate.** These no longer block the teacher:
- **River planform.** Meander shape becomes a runtime function of the river field (`core/world/water/riverField.js`),
  with its own knobs. It needs no teacher.
- **Lake outlets and connectivity.** These belong to the planet solve and the river field.

## 7. Brief for Codex

````markdown
Read TEACHER_REVIEW.md in full. It replaces the spawn gate in the 27 Nov brief. That gate cannot be passed: real
DEM crops fail it (section 3.1), and the best candidates already pass more range tests than a real crop would. Stop
tuning statistics.

Work through TEACHER_REVIEW.md section 6, steps 1 to 7, in order. Rules:
- Timebox each step: steps 1-3 together 4 hours; steps 4 and 5, 10 hours each; step 6, 6 hours; step 7, 10 hours.
  At the end of a timebox, stop and report, pass or fail. Then go on to the next step unless the owner says
  otherwise.
- Each open question still gets at least three substantially different approaches. Each approach gets at most three
  runs. Then measure, compare and pick one. Write a failure report for each approach: what you tried, the measurement,
  and what you would try next.
- Do not add new statistics or change metric definitions. If you must, re-score all earlier candidates and report
  both versions.
- No window larger than 32.8 km. Nothing beyond the window is solved locally; it comes from the frozen planet run.
- No per-site flags or manual fixes in the teacher. If a window needs one, log it as a T3 failure and continue.
- Keep /private/tmp under 20 GB. Delete the fields of rejected candidates once they are scored. Keep durable inputs
  outside /private/tmp.
- Refresh valley_lab/spawn.html (blind pairs) at the end of steps 2, 5 and 6. The owner's eye is the gate.
- Keep the exploration log to one short paragraph per step, with links to images.
- Do not commit without the owner's OK.
````

## 8. Decision for the owner

**What is the teacher's input?**

- **A. Default.** The teacher erodes the game's land. It may carve deep valleys, but its 2 km low-pass stays close
  to the authored land (T2). The cascade then works as planned, and the student learns a residual.
- **B.** The teacher builds new mountains from coarse controls, as it does now. Then the game's base terrain must
  change to supply what the teacher needs, such as structural grain, a lower massif and uplift zones. Otherwise the
  student must invent the mountain on its own. That is a larger generative model and a different project.

The brief assumes A. Tell Codex if you want B.

## 9. Reproduce

```sh
python3 docs/erosion_review/scripts/gate_audit.py /private/tmp/spherecraft-spawn
/private/tmp/spherecraft-oracle-env/bin/python -B docs/erosion_review/scripts/ridge_lowpass.py \
    spawn-graded-references:beni spawn-graded-references:huallaga spawn-fault-debris-cut-budget:sharedBedGrade
```

The height comparison in section 4.1 reads `proto.f32` and `sharedBedGrade.f32` (1025², 16 m, channel 0) in
`/private/tmp/spherecraft-spawn/spawn-fault-debris-cut-budget`.
