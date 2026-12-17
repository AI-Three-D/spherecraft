# site1.py: run run_site.py with tectonics module constants overridden from PROV (as hills/prov0.py does for L0)
import os, runpy, sys
sys.path.insert(0, os.getcwd())
from oracle import tectonics
for kv in filter(None, os.environ.get("PROV", "").split(",")):
    k, v = kv.split("=")
    assert hasattr(tectonics, k), k
    setattr(tectonics, k, float(v))
sys.argv = ["run_site.py"] + sys.argv[1:]
runpy.run_path("run_site.py", run_name="__main__")
