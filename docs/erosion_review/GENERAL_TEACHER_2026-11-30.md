# General teacher rebuild: first controls

This is an internal research record, not a production-readiness claim. The
owner asked for a teacher that accepts varied starting terrain and does not
invent unnatural lakes or rivers. [Earlier recovery and planet controls](RECOVERY_2026-11-30.md)
describe the missing v1 and why the planet authority is still provisional.

## Input and water ownership

The experimental [TeacherGrid](../../tools/valley-lab/oracle/teacher_grid.py)
accepts arbitrary finite rectangular height arrays and separately supplied lake,
ocean and river masks, stages, runoff, erodibility and uplift. No water body is
inferred from height by this input boundary. Supplied rivers need explicit
downstream receivers; the adapter rejects cycles, disconnected receivers and
uphill stages over 4 cm. Existing wet beds, stages and masks are retained.
Neighbouring dry samples below a water stage are identified as inherited
conflicts; their original elevation is protected without raising a new bank.
This sample-level check is conservative and is not the 2 m water-field audit.
As of 4 Dec, terrestrial runoff is zeroed on all supplied wet cells; explicit
water discharge may still enter through `inflow`. Lake precipitation,
evaporation, deficits and storage need their own budget. Earlier teacher runs
predate this correction and should not be treated as having the revised water
accounting. Repeating the same short stochastic control on all five original
samples produced identical saved float32 terrain heights. Those controls
treat lakes as terminals, so this does not validate lake outflows.

A later 16 m audit interpolated the 64 m control's height change onto two
independent fine samples, while holding the existing wet beds fixed. It found
122 additional lake-water samples at spawn and 16 additional sea samples in
the lowland. A [fine-water guard](../../tools/valley-lab/oracle/fine_water_guard.py)
uses caller-supplied water masks and floors to prevent those sampled changes
without raising land above its input. Its graded option spreads both erosion
and uplift corrections, reports impossible fixed-boundary transitions, and
can reject them. In overlapping 2 m patches around affected spawn samples,
it produced no additional sampled water or newly steep neighbour pairs. Two
independently guarded 48 m tiles agreed exactly over their 44 m overlap with
a 322 m halo derived from the coarse delta bound. Corrections reached the edge
of 140 of the 145 small patches; only the larger haloed tile comparison has a
bounded neighbourhood. These are local sample checks: continuous masks, full
shorelines, drainage, LODs, sediment accounting
and runtime integration remain open.

The [game adapter](../../tools/valley-lab/oracle/teacher_grid_game.py) reads
existing sampled game lakes and ocean into that interface. It does not yet
import the game river registry or turn the planet prototype's inferred
depressions into authoritative water. At 16 m the saved cold-lowland input
has 51 inherited low dry neighbours, with a maximum 5.67 m stage difference;
these need a fine shoreline and connectivity review. They are not silently
fixed or counted as teacher-created water.

One set of Fastscape parameters was used without site-specific tuning on
five 16.384 km samples: alpine, plateau, cold lowland, coast and spawn. All
preserved their sampled water masks and wet beds. The no-water synthetic flat,
slope, peak and closed-basin tests also stayed dry. This does not establish
natural rivers or a representative corpus of all possible terrain types.
An additional common-setting test evolved six synthetic inputs: flat dry land,
a closed basin, a crater, folded ridges, a coastal island and an explicitly
supplied lake with a draining river. It preserved all supplied wet beds and
masks, and introduced no water into the four dry scenarios. These are numerical
and ownership checks; they do not validate the visual quality or lake-to-river
discharge.

## Boundary and mesh controls

Two independently evolved 16.384 km windows have centres 6.016 km apart and
identical input heights in a shared 4.096 km square. With 100,000 years of
evolution at a 500-year step, the local fixed-rim controls produced:

| Mesh | Mean / maximum shared height difference | Observation |
| --- | --- | --- |
| Raster | 0.092 / 4.86 m | Straight, grid-like scars in some sites. |
| Window-seeded jitter | 0.796 / 34.92 m | Mesh randomness changes with the window. |
| Window-seeded blue noise | 0.712 / 39.73 m | Less grid alignment, but the mesh still changes with the window. |
| Position-seeded jitter in a shared projection | 0.099 / 4.48 m | Much less disagreement; local drainage and boundary effects remain. |
| Position-seeded stochastic raster routing | 0.0000114 / 0.0019 m | The short test agrees more closely. Lake outflow and a shared parent are still absent. |

The new mesh hashes spherical positions for the jitter. It is anchored for
shifted windows **using the same projection**; it is not a cube-face or
different-projection solution. All four checks preserved their 51 shared wet
samples and stages. The above short controls are not full regional histories.

A separate [fixed-reach prototype](../../tools/valley-lab/oracle/fixed_reach.py)
uses canonical padded solves and smooth overlapping weights. Two independently
created requests on the same 32.8 km input recomputed their tiles and agreed
exactly on 6,561 heights over a 5.12 km square; wet bed differences were at most
1.14e-13 m. [Hillshade](canonical-probe-first.png). It uses one shared input
projection and fixed local rims. It does **not** yet prove that independently
sampled planet windows, parent drainage, cube faces, LOD transitions or river
geometry agree, and blending can create doubled or softened channels. The
prototype needs those checks before it can be a hierarchy boundary contract.

## Controls for straight gullies

Each control used the same 100,000-year process and the position-seeded mesh
on all five sites; no site-specific flags or automatic parameter search were
used. None is a visually acceptable teacher yet.

| Approach | Observation / failure | Next work |
| --- | --- | --- |
| [Native rock and rainfall](general-native-lakes.png) | The spawn massif develops long parallel flutes. Plateau ridge sinuosity is 1.00 on 64 traces. | Establish a coarse branching history rather than only incising an undissected dome. |
| [World-anchored rock resistance](general-rock-lakes.png) | Rock variation changes local incision but leaves the flutes; plateau ridge sinuosity is 1.00 on 68 traces. | Test rock history and larger connected valleys, not just a static resistance field. |
| [World-anchored rainfall](general-rain-lakes.png) | The flutes remain; plateau ridge sinuosity is 1.00 on 65 traces. | Give rainfall and upstream discharge consistent parent-scale histories. |
| [Generated upstream land](general-generated-lakes.png) | Land creation changes the broad surface but leaves flutes and produces awkward lowland patches. Plateau ridge sinuosity is 1.00 on 81 traces. | Try a terrain-building process coupled to drainage; represent its broad output in the game and student inputs. |
| [Position-seeded downhill routing](general-stochastic-lakes.png) | The massif shows more branching, but still has long aligned gullies; plateau ridge sinuosity is 1.00 on 81 traces. No water surface is generated. | Check timestep sensitivity, boundaries, and connected parent water before judging it as a teacher. |
| [World-anchored residual displacement](residual-warp-control-lakes-2026-12-04.png) | A non-physical post-process preserved sampled wet beds but left the spawn ridges at 1.00 and increased dry terminal cells at all five sites; spawn rose from 212 to 377. | Reject this control; future shaping needs to evolve with drainage and sediment rather than displace its finished result. |
| [Bend-driven bank incision](lateral-raster-control-lakes-2026-12-05.png) | A shared 100,000-year control left the spawn ridges at 1.00 and increased dry terminal cells at all five sites; spawn rose from 212 to 303. Removed sediment was not routed. | Reject this control; it does not resolve the visible flutes or the drainage and sediment problems. |

The generated-land control is opt-in and is only an experimental upstream
input. It is not in the game. The 2 km low-pass difference from the original
game sample reaches 80.59 m at the plateau's 95th percentile in this short
control. The proposed 100 m T2 value is a diagnostic, not approval to replace
the user's authored landscape.

The original [uplift-driven terrain paper](https://www.cs.purdue.edu/cgvlab/www/resources/papers/Cordonnier-Computer_Graphics_Forum-2016-Large_Scale_Terrain_Generation_from_Tectonic_Uplift_and_Fluvial_.pdf)
reports that the form of the uplift gradient affects drainage patterns; this
motivates testing piecewise uplift and longer histories. The suggested
closed-loop fit to a target game surface remains a separate experiment, not a
claim that the paper itself implements that fit.
The alternative downhill routing is motivated by the position-seeded random
receiver selection described by [Tzathas et al.](https://www-sop.inria.fr/reves/Basilic/2024/TGSC24/Analytical_Terrains_EG.pdf).
This trial uses an implicit raster stream-power step and explicit diffusion;
it is not an implementation of their analytical terrain method. In the saved
trial authored wet cells terminated its erosion flow. Repeating its
100,000-year, 64 m process at 250 rather
than 500 years per step gave 0.0087 m mean surface difference at spawn and
0.0017 m at the plateau; the existing incised-channel check gave 1.0 exact F1
in both 4.096 km crops. This is a short, coarse-grid timestep check, not the
required 16 m reference-process convergence test.

Two longer, 1-million-year controls ran the same settings across the five
sites, one with the native uplift map and one with opt-in world-anchored
piecewise uplift. Both preserved sampled water, but the spawn massif's parallel
gullies became more pronounced ([native](long-native-lakes.png),
[piecewise uplift](long-uplift-lakes.png)). Their 2 km low-pass difference at
the coast reached 229 m and 141 m respectively at the 95th percentile. Neither
is accepted: simply extending these local histories did not produce a general
teacher. The uplift control is a candidate upstream terrain-generation input,
not a change already available to the game or student.

## Explicit routing and preliminary learner

The newer raster prototype accepts parent-supplied discharge and an explicit
lake-cell receiver graph alongside the existing river receivers. A directed
topological accumulation handles equal-stage lake cells, preserves specified
wet beds, and rejects cycles, disconnected routes and uphill steps over 4 cm.
The stochastic process now rejects a route out of a lake, or between lake
cells whose shared identity is unknown, unless a caller explicitly enables
the old unbudgeted passthrough for a diagnostic. A graph alone cannot justify
releasing all incoming water. Lake cells with no receiver are terminals; this does not simulate lake storage,
calculate outlets or create water. The prior shared-tile Fastscape prototype
does not support parent inflow or lake outlets and now rejects them rather than
silently ignoring them. Its cached source is snapshotted so later changes to
inputs cannot mix revisions within a field. Neither experimental process has
yet been integrated with the planet authority.

The old planet sampler disabled lake basins, so its inferred lakes cannot be
used in place of the game's lakes. The new
[authored-water survey](../../tools/planet-solve/sampleAuthoredWater.mjs) has
covered all six 206-by-206 faces using 16 sampled positions per coarse cell.
Across 4,073,856 positions it found 407 distinct active lake records, 297 of
which were observed as wet at a sub-sample. The other 110 complete records are
retained: finite sampling cannot establish that their lakes are absent. The
survey uses capped areas, restarts safely when the GPU lake table fills, and
checks block hashes when resuming. Repeated records had no stage differences
over 4 cm or numerical geometry changes over 1e-6; all sampled lake slots had
stable identifiers and active records. Two independent shifted lake-table
requests reproduced all 745 checked positions in the spawn and lowland blocks,
including water kind, lake key, stage and authored height. The explicit
[export](../../tools/planet-solve/exportAuthoredWater.py) preserves the raw
sampled footprints and all lake records; it does not fill coarse cells or infer
outlets. Coverage is still sampled, and the surveyed records have not yet been
connected to a whole-planet outlet and discharge solution.
An independently repeated survey now has checksums for every sample block and
its lake-record metadata. Its exported fields match the earlier survey
byte-for-byte. The survey and new local samples also carry the same fingerprint
of the generated terrain shaders, uniforms and lake-table source; the parent
handoff rejects mismatched or missing fingerprints by default. This fingerprint
does not by itself prove that the water graph or a runtime river publication is
complete.

The [static planet routing control](../../tools/planet-solve/authoredFlow.js)
operates on the 824-by-824 subcell grid, uses only explicitly sampled wet
surfaces, and generates no river or lake masks. With the original runoff
proxy, 90.6% of its runoff terminated in dry pits. Three fixed-budget terrain
proposals, none accepted, were compared on the same grid: 64 m of bounded
[cuts](../../tools/planet-solve/breachAuthored.js) left 82.4% of runoff at dry
terminals; 64 m of dry [infill](../../tools/planet-solve/fillAuthored.js) left
82.7%; and combined 64 m cut and fill left 70.9%. They preserve sampled wet
beds, but do not solve lake outlets and have not passed visual, fine-shore or
mass-balance checks. [Spawn cut diagnostic](global-breach-lakes.png) ·
[Spawn infill diagnostic](global-fill-lakes.png). Their projected maps are
diagnostics, not an approved game implementation.

The first proxy assigned substantial runoff to arid terrain. An optional
[climate water mapping](../../tools/valley-lab/oracle/climate_water.py) matches
the existing planet precipitation, potential evaporation and Budyko model;
with it, the unchanged static terrain still routes 90.2% of land runoff to
dry terminals. Lake surfaces no longer receive land runoff a second time. A
preliminary area-sampled water budget reports positive balances for 164 and
non-positive balances for 133 of the 297 lakes observed as wet; the other
110 records have no wet sub-sample. These are not proven terminal/outlet
decisions: terrain pits interrupt catchments, lake footprints are undersampled,
and the calculation does not route water through lake chains.

The game's existing [lake river planner](../../core/world/hydrology/lakeCellRivers.js)
was also probed with the recovered records. Among the first 40 lakes in global
height order, 28 were too small and 12 were classified as enclosed; no rivers
were emitted. A conservative window-size check stopped before the next lake.
The game plans lazily around the camera, so even a completed global run needs
an order-independence check before it can be the shared authority.

An experimental [basin balance](../../tools/valley-lab/oracle/basin_balance.py)
uses runoff, net lake evaporation, and explicit boundary outlets to distinguish
potential overflow from potential terminal basins. It leaves the caller's
water mask and stages untouched; an unresolved flat reports an area fraction
instead of arbitrarily selecting wet pixels. Tests cover dry basins, overflow,
existing water and budget conservation. A five-site diagnostic also preserved
the supplied water, but its window rims were treated as open outlets, so the
proposals are not authoritative lake placement or river connectivity.

The [graph handoff](../../tools/valley-lab/oracle/flow_partition.py) now
extracts each entering edge's discharge from an explicit, directed parent
graph. A child recomputes the same discharge on the shared grid, including
when water leaves and re-enters its boundary; a test also passes a connected
river and lake through the [child adapter](../../tools/valley-lab/oracle/partition_teacher.py)
without changing water ownership. The stochastic process can use that supplied
graph and rejects dry edges that are not downhill on the current surface. This
is an exact **single-snapshot, same-resolution** conservation check, not a
planet-to-window projection or a time-evolving boundary solution. In
particular, the old planet run does not yet contain authored lake records and
cannot safely be used as this parent.
Two overlapping 10.176 km windows of the actual spawn sample reproduced the
shared parent's discharge within 9.4e-10 m³/year over their 8.128 km overlap;
their sampled wet masks and levels matched exactly. This control did not evolve
the parent or make the child supply boundary elevations over time.
With a fingerprint-matched global climate snapshot, two independent 16.384 km
windows centred 6.016 km apart were evolved for 100,000 years. In their common
4.096 km crop the saved float32 heights differed by at most 0.000061 m, and
all 51 shared wet samples and stages matched. This short test still has static
inflows, fixed local rims, no lake outflows, and possible coarse/fine runoff
double counting near the boundary; it is not a complete T1 or river audit.
The [canonical tile prototype](../../tools/valley-lab/oracle/hierarchical_tile.py)
now accepts those fingerprint-matched parent inflows. Two independent 10 kyr
recomputations agreed exactly at 441 samples spanning 5.12 km and preserved
the seven sampled wet beds. It still uses one shared source/projection and a
static parent; history, blending impacts on channels, and LODs remain open.

An optional [sediment transport control](../../tools/valley-lab/oracle/sediment_flux.py)
tracks fluvial incision, deposition, export and retained material. It holds wet
beds fixed, prevents an uphill deposit, and protects the immediate water edge
from a raised rim. A single 10 kyr setting on five climate-driven samples
preserved their water and balanced the tracked material, but large fractions
remained at dry sinks; the broad valley floors are not solved. These images
are diagnostics: [spawn](sediment-control-lakes.png) ·
[cold lowland](sediment-control-lowland.png).

A [small fixed-reach learner](../../tools/valley-lab/oracle/experiments/provisional_student.py)
was fitted to twelve 4.096 km patches drawn from three sites, using the
100,000-year stochastic controls as *provisional* targets. Two separate sites
were held out. On the held-out lake and lowland sites, full-site height MAE
was 2.10 m and 2.52 m versus 3.50 m and 4.55 m for the input and 5.11 m and
5.09 m for the RuneVision sample. However, the existing central 4.096 km
incised-channel F1 was zero for the student on both sites: the teacher had
312 and 47 classified cells in the respective centre crops, while the student
had none. These small height changes
are not evidence of acceptable channels. The training patches overlap broader
site context; they are not twelve independent regional solves. The model has
not been integrated into the game, and it is not a substitute for a usable
teacher. [Lake comparison](provisional-student-lakes.png) ·
[Lowland comparison](provisional-student-lowland.png).

### Authored lakes and river proposals

The full planet survey recorded 407 authored lake records. The coarse sample
observed wet pixels for 297. A 16 m survey subsequently found water in all
110 remaining records, and a separate resampling confirmed each record's
owner and level. The climate-driven parent currently routes most land runoff
to dry terminals and is **not** an authoritative planet solution. Bounded
breaching and filling controls did not resolve that problem.

The game-grid adapter also protects every sampled dry cell from crossing the
global sea level, including after float32 export. It rejects a dry input that
already conflicts with the game's ocean instead of raising or relabelling it.
That sample constraint does not protect the finer terrain between samples;
the separate fine-water guard and continuous shoreline work remain necessary.
The same bounded 100,000-year control on five sites produced no additional
64 m ocean samples, and its float32 terrain was identical to the earlier
matched control. Those runs do not establish continuous shoreline safety.

The experimental lake graph proposes connections from globally sampled
terrain. It does not publish water. Its partial climate budgets propagate
unknowns, and cannot establish complete lake-chain discharge. Of 65 coarse
connections, 53 admitted a 2 m centreline profile, but the first bank survey
missed many gaps between stations. Fitting and independently checking banks
every 2 m left 14 profiles with no observed centreline or bank constraint
violation; 11 had positive *partial* water balances. These are still
proposals, not a finished river network.

The [river field probe](../../tools/planet-solve/probeActualRiverField.mjs)
then baked those 11 profiles with the game's existing river-field code and
one shared diagnostic width. Each sampled raster connected its source to its
destination, with no wet raster cell exceeding the 24 m cut limit. The field's
meanders move water off the candidate centreline, so a dry point on that line
does not by itself establish a disconnected river. The probe uses sampled lake
masks as bake inputs; it is not a runtime integration, a complete water
budget, a cross-face connectivity test, or an independent shader audit. The
field's effect on existing beds, surrounding ground, visual quality, and the
hierarchical terrain output still needs acceptance before any publication.

The unprotected field altered some supplied lake or sea bed texels at all 11
mouths, although their sampled stages were unchanged. An opt-in bake mask
now preserves those wet texels and their stages, and all 11 raster paths
remained connected in the diagnostic. It does not yet preserve the continuous
surface: interpolation still changed 9–27 submerged samples per path by more
than 5 cm, with a worst change of about 46 cm. A two-texel protected land
border eliminated the sampled interpolation change in one test but broke
the river's connection to its destination. Neither option is approved as a
complete shoreline solution; the runtime does not enable them.
On one path, a hypothetical continuous mask created up to a 0.71 m step
across independently sampled points at most 1.3 cm apart. A four-metre smooth
land-side taper disconnected that path in a raster approximation; a linear
one remained connected in that approximation. Across all 11 paths, the
four-metre linear taper disconnected eight and the two-metre linear taper
disconnected one. A one-metre taper is below the raster's resolution. None
has been rebaked or tested as a continuous field, and the approximate 2 m
routing check cannot establish continuous shoreline quality or connectivity.
The first field probe accidentally omitted the receiving sea stage for the
two ocean-bound paths, so the original ocean-mouth results are invalid. The
corrected probe supplies a destination mouth and level for sea as well as
lake receivers; its new reports must be used for those cases.
With that correction, a 6.25 cm local grid and a hypothetical 0.5 m linear
land-side taper kept all 22 sampled mouths connected at a 2 cm depth threshold.
This is a local approximation using distance to sampled wet cells: it has not
been rebaked, evaluated in the runtime shader, or checked over complete paths.

The 110 small lakes have matching samples in 363 parent cells whose sampled
centres are dry. Their sampled footprints and stages cannot safely be turned
into whole-cell water. The [subcell uncertainty](../../tools/planet-solve/subcellWater.py)
control marks 1,321 cells in total along their downstream paths on the current
provisional receiver graph. The [parent handoff](../../tools/planet-solve/parentInflow.py)
can report the flagged inflows and optionally reject them. A positive control
on a real affected edge confirmed that strict rejection works; five existing
site windows had no flagged boundary edges. Absence of a flag is not a clean
bill of health: missing routes, incomplete lake budgets, and parent/fine
stage differences remain unresolved.

A separate [terminal classification](../../tools/planet-solve/terminalClasses.py)
traces every current parent path to its existing dry, lake, or ocean endpoint.
Across the five test windows, 414 of 428 incoming parent edges end at dry
terminals, five at unbudgeted lakes, and nine at ocean. A dry terminal can be
a legitimate closed basin; the classification describes the current graph,
not a validated outcome. The handoff can optionally reject positive inflows
whose downstream endpoint is dry or an unbudgeted lake. This conservative
screen rejects all five windows today. Even an ocean endpoint does not certify
the intervening path or turn the provisional parent into an authority.

The hierarchy can also screen for those known subcell lakes inside a tile.
The spawn sample's two candidate parent cells belong to one lake, whose four
sampled wet points have the matching registered level. Stable lake identities
are checked against the exact water-export manifest; the known samples do not
establish the lake's full extent or its outlet. Strict screening continues to
reject the affected tile. Other missing or unsurveyed water is not ruled out.

A bounded 2 m survey of that lake found 3,428 wet samples, none on the
survey edge. A separate 4 m run reproduced all 10,609 common samples and
owners. Treating samples as vertical columns gives roughly 13,712 m² area
and 19,405 m³ storage at the supplied level; the 4 m estimate is similar,
but neither proves the continuous footprint. A four-neighbour search to the
nearby survey edge finds a sampled saddle about 1.73 m above that level.
It stops at the edge, so neither the downstream destination nor an outlet
is established, and the result does not justify creating a river. A wider
4 m survey reaches an edge about 940 m along a sampled path over essentially
the same saddle. A local downhill-routing control estimates about 60,000 m³
per year of land runoff toward the lake, versus about 13,000 m³ per year of
net lake evaporation under the existing climate proxy. Those figures omit
unknown inflow from outside the survey, and over 100,000 land samples route
to unresolved dry terminals. They are not a validated catchment or a reason
to create an outlet; the possible surplus exposes the unsolved storage and
water-level problem. A separate sampled connectivity control shows that a
2 m rise would connect this lake to extensive lower terrain at the wider
survey boundary. This is not a prediction that the area floods: it shows why
a local storage curve cannot determine the spill's destination or fill history.
The same survey and controls were also run on three other lake records across
the planet. Their sampled escape saddles range from roughly 2.3 m to 5.5 m
above their supplied levels; all four sampled paths terminate at their survey
edges. These checks do not generalize to every lake or verify downstream flow.

An experimental [lake storage step](../../tools/valley-lab/oracle/lake_storage.py)
balances explicit inflow, precipitation, evaporation, storage and an optional
caller-supplied outlet rating. A closed lake never acquires an outlet by
default, and insufficient surveyed capacity is reported as an error. It needs
surveyed stage-volume and area curves, a verified outlet where one exists,
and suitable timesteps; none are established by the spawn ownership check.
A separate [network control](../../tools/valley-lab/oracle/lake_network.py)
transfers water only along explicit supplied connections and rejects cycles,
capacity overflows and sampled endpoint stages that permit backwater. It
assumes supplied outlet ratings remain valid throughout a step and is not a
hydraulic backwater solver. A [bounded basin storage control](../../tools/valley-lab/oracle/basin_storage.py)
also represents the volume needed to fill a lower secondary depression at a
saddle before the original lake can rise further. On four sampled lakes its
maximum stored volumes match direct sample sums below the surveyed edge. It
can advance a uniform climate budget while its sampled surface area is known,
and stops with accounted elapsed time at an unresolved secondary basin or
survey limit. For monotonic filling it can bound the time across uncertain
secondary-basin areas, under constant supplied forcing. It does not locate
partially filled water, solve an outlet, or verify the climate and catchment.
These components are not connected to the planet or terrain solver yet.
An explicitly selected dry depression can start with zero water: open-water
rain is not applied until water has been supplied through land runoff. Selecting
a routing low point alone does not publish a lake.

Both basin proposal solvers also identify the minimum on a waterless,
closed domain as an **unresolved routing root**, with its routed inflow,
rather than presenting that seed as an actual outlet or water body. This
reports missing storage and evaporation; it does not solve them.

The reports, input samples, generated heightfields and source snapshots are in
`../spherecraft-erosion-data/rebuilt-2026-11-30` beside the repository. The
fixed-reach prototype and these controls remain offline; no production teacher
has been approved.
