# prov0.py: run run_level0.py with tectonics module constants overridden from PROV="CRATON=0.2,HILLS=0.8"
import os, runpy, sys
sys.path.insert(0, os.getcwd())
from oracle import tectonics
for kv in filter(None, os.environ.get("PROV", "").split(",")):
    k, v = kv.split("=")
    assert hasattr(tectonics, k), k
    setattr(tectonics, k, float(v))
sys.argv = ["run_level0.py"] + sys.argv[1:]
runpy.run_path("run_level0.py", run_name="__main__")
