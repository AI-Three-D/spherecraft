"""The simulation-hydrology lab: one scenario, the L0 globe and the fixed validation windows, recorded and measured.

  python run_lab.py SCENARIO.json [--jobs 4] [--threads 2] [--only l0|windows|metrics]

A scenario (lab_scenarios/*.json) names the run and holds its settings, so that the studio can later write the same
file. Sections:

  name         the run's name: everything goes to DATA/lab/NAME (never into an existing level such as t18)
  l0           {"args": [run_level0.py arguments]} to run a new L0 globe with the recorder, or
               {"reuse": "path"} to start the windows from an existing L0 (read only)
  windows      {"sites": "lab_sites.json", "level": 1}: the fixed validation set (oracle/labsites.py)
  record_every {"l0": 10, "l1": 10}: steps between the recorder's frames
  (later: climate history and ice ages, ice physics, starting features such as craters and calderas)

Each step is skipped when its output is there, so a scenario can be resumed or extended. Output:

  DATA/lab/NAME/l0/                       the globe, with lab_* records
  DATA/lab/NAME/sites/SITE/L1/            each window, with lab_* records
  DATA/lab/NAME/metrics.json              oracle/hydrometrics.py for the globe and every window
  DATA/lab/NAME/lakes.csv                 every lake of every window (made and kept)
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.abspath(os.path.join(HERE, "../../../spherecraft-erosion-data/oracle"))
PY = sys.executable


def lab_dir(sc):
    return os.path.join(DATA, "lab", sc["name"])


def resolve(p):
    return p if os.path.isabs(p) else os.path.join(DATA, p)


def run_l0(sc):
    out = os.path.join(lab_dir(sc), "l0")
    if "reuse" in sc["l0"]:
        return resolve(sc["l0"]["reuse"])
    if os.path.exists(os.path.join(out, "meta.json")):
        return out
    sys.path.insert(0, HERE)
    import run_level0
    from oracle import labrec
    args = run_level0.parser().parse_args(["--input", resolve(sc["l0"].get("input", "inputs/planet-512.f32")),
                                           "--out", out] + list(sc["l0"].get("args", [])))
    every = sc.get("record_every", {}).get("l0", 10)
    run_level0.run(args, recorder_fn=lambda g, t0: labrec.Recorder(g, t0, history_years=args.dt * args.steps,
                                                                    every=every))
    return out


def window_cmd(sc, l0, site, out):
    return [PY, os.path.abspath(__file__), "_window", json.dumps(sc), l0, json.dumps(site), out]


def _window(sc, l0, site, out):
    """One validation window (run in its own process)."""
    import numpy as np
    from oracle import labrec, levels
    level = sc["windows"].get("level", 1)
    core, halo = {1: (192, 32), 2: (384, 64), 3: (768, 128)}[level]
    d = np.array(site["dir"], np.float64)
    reg = levels.Region.around(d / np.linalg.norm(d), 256 * 4 ** level, core, halo)
    spec = levels.level_spec(level)
    game = levels.GameInput(resolve(sc.get("game_l1", "inputs/planet-1024.f32")), 1024)
    meta = json.load(open(os.path.join(l0, "meta.json")))
    hist = meta.get("params", {}).get("dt", 20e3) * meta.get("params", {}).get("steps", 1000)
    every = sc.get("record_every", {}).get("l1", 10)
    levels.run_region(l0, reg, spec, game, out, steps=sc["windows"].get("steps"), verbose=True,
                      recorder_fn=lambda g, t0: labrec.Recorder(g, t0, history_years=hist, every=every))
    with open(os.path.join(out, "lab_site.json"), "w") as f:
        json.dump(site, f, indent=1)


def run_windows(sc, l0, jobs, threads):
    sites = json.load(open(os.path.join(HERE, sc["windows"].get("sites", "lab_sites.json"))))["sites"]
    todo = []
    for s in sites:
        out = os.path.join(lab_dir(sc), "sites", s["name"], f"L{sc['windows'].get('level', 1)}")
        if not os.path.exists(os.path.join(out, "meta.json")):
            todo.append((s, out))
    env = dict(os.environ, OMP_NUM_THREADS=str(threads))
    running = []
    t0 = time.time()
    while todo or running:
        while todo and len(running) < jobs:
            s, out = todo.pop(0)
            os.makedirs(out, exist_ok=True)
            log = open(os.path.join(out, "run.log"), "w")
            p = subprocess.Popen(window_cmd(sc, l0, s, out), cwd=HERE, env=env, stdout=log, stderr=subprocess.STDOUT)
            running.append((p, s["name"], log))
        time.sleep(2)
        for item in list(running):
            p, name, log = item
            if p.poll() is not None:
                log.close()
                running.remove(item)
                print(f"window {name}: exit {p.returncode} at {time.time() - t0:.0f} s", flush=True)
                if p.returncode != 0:
                    raise SystemExit(f"window {name} failed, see its run.log")
    return sites


def run_metrics(sc, l0, sites):
    from oracle import hydrometrics
    res = {"scenario": sc, "l0": None, "windows": {}}
    rows = []
    if os.path.exists(os.path.join(l0, "meta.json")):
        r = hydrometrics.measure(l0)
        for k in ("lake_rows_kept", "lake_rows_made"):
            r.pop(k, None)
        res["l0"] = r
    for s in sites:
        d = os.path.join(lab_dir(sc), "sites", s["name"], f"L{sc['windows'].get('level', 1)}")
        if not os.path.exists(os.path.join(d, "meta.json")):
            continue
        r = hydrometrics.measure(d)
        for state in ("kept", "made"):
            for row in r.pop(f"lake_rows_{state}", []) or []:
                rows.append({"site": s["name"], "class": s["class"], "state": state, **row})
        r["site"] = s
        res["windows"][s["name"]] = r
    with open(os.path.join(lab_dir(sc), "metrics.json"), "w") as f:
        json.dump(res, f, indent=1)
    if rows:
        with open(os.path.join(lab_dir(sc), "lakes.csv"), "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            w.writeheader()
            w.writerows(rows)
    return res


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "_window":
        _, _, sc, l0, site, out = sys.argv
        _window(json.loads(sc), l0, json.loads(site), out)
        return
    ap = argparse.ArgumentParser()
    ap.add_argument("scenario")
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--only", choices=["l0", "windows", "metrics"], default=None)
    a = ap.parse_args()
    sc = json.load(open(a.scenario))
    os.makedirs(lab_dir(sc), exist_ok=True)
    with open(os.path.join(lab_dir(sc), "scenario.json"), "w") as f:
        json.dump(sc, f, indent=1)
    t0 = time.time()
    l0 = run_l0(sc) if a.only in (None, "l0") else (resolve(sc["l0"]["reuse"]) if "reuse" in sc["l0"]
                                                     else os.path.join(lab_dir(sc), "l0"))
    print(f"L0 ready: {l0} ({time.time() - t0:.0f} s)", flush=True)
    if a.only == "l0":
        return
    sites = run_windows(sc, l0, a.jobs, a.threads) if a.only in (None, "windows") else \
        json.load(open(os.path.join(HERE, sc["windows"].get("sites", "lab_sites.json"))))["sites"]
    print(f"windows ready ({time.time() - t0:.0f} s)", flush=True)
    if a.only == "windows":
        return
    run_metrics(sc, l0, sites)
    print(f"metrics ready ({time.time() - t0:.0f} s)", flush=True)


if __name__ == "__main__":
    main()
