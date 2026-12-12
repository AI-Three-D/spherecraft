# Forcing constants of levels built before the forcing record (2026-12-10)

A tectonic level now records the forcing it ran under (`meta.json` "forcing": every numeric constant of
`oracle/tectonics.py` and `oracle/climate.py`, and a fingerprint of the provinces and uplift history), and a child
level adopts it and checks it (`levels.adopt_parent_forcing`). Levels built before that record none. A child of one
needs `ORACLE_LEGACY_FORCING=<one of these files>` (or `defaults`, to accept the code's current constants).

Each file holds the constants that differed from today's defaults when the level was built, from the build
records (the calibration's `prov-*.txt`, `docs/erosion_review/HANDOFF_2026-12-10.md` tables 4 and 5.3).
`SWELL` did not exist before t19c: the swells rose at the full `u_upland`, which is `SWELL = 1`.

Limits: a legacy parent has no fingerprint, so only the constants are restored. The code is not checked; if a
formula changed since the level was built (as it did between t16 and t18: hill country, ranges, province scales),
its child still gets today's formula. Levels older than t18 (t14, t16-ice10) are not listed for that reason.

| File | Build |
|---|---|
| `l0-t18c.json` | t18 (what the owner reviewed in the game) |
| `l0-t19a.json` .. `l0-t19g.json` | the t19 calibration variants (t19d: the whole-planet t19) |
