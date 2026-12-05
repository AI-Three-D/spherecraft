"""Matched control using a few thick units in the existing uplifted rock column."""
from pathlib import Path
import hashlib
import json
import sys

import numpy as np

sys.path.insert(0,"tools/valley-lab/oracle")
import run
from spawn_massif import main


def formation_resistance(elevation, offset, strength):
    # Contact depths are in pre-uplift rock coordinates. The existing model
    # still supplies the mapped dip, fault displacement, and lithology.
    rock = elevation - offset
    thresholds = (-520., -130., 230., 630., 1120.)
    thickness = (45., 62., 54., 83., 72.)
    erodibility = (-.54, .35, -.81, .65, -.23, .71)
    value = np.full_like(rock, erodibility[0])
    for i, (level, transition) in enumerate(zip(thresholds, thickness)):
        weight = .5 + .5 * np.tanh((rock - level) / transition)
        value += (erodibility[i+1] - erodibility[i]) * weight
    return np.exp(strength * value)


if __name__ == "__main__":
    run.layer_factor = formation_resistance
    output = Path(sys.argv[2])
    main()
    report=output.with_suffix(".json")
    meta=json.loads(report.read_text())
    meta.update(strataModel="five-spaced-formation-contacts",
                strataScriptSHA256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
    report.write_text(json.dumps(meta,indent=2)+"\n")
