"""Render the existing desktop implementation for the browser parity test."""
from importlib import import_module
import json
import os
import random
import subprocess
import sys

if os.environ.get("VMU_REFERENCE_SCALAR") == "1":
    _run = subprocess.run

    def _scalar_run(command, *args, **kwargs):
        if isinstance(command, (list, tuple)) and os.path.basename(str(command[0])).lower().startswith("ffmpeg"):
            command = [command[0], "-cpuflags", "0", *command[1:]]
        return _run(command, *args, **kwargs)

    subprocess.run = _scalar_run

from audio_constructor import DESKTOP_METHODS, Step, process_desktop

class FixtureRandom(random.Random):
    """Keep the random controls aligned with the browser comparison fixture."""

    def random(self):
        return 0.625

    def _randbelow(self, n):
        return int(self.random() * n)


fixture = FixtureRandom()
fixture.Random = FixtureRandom
for operation in DESKTOP_METHODS:
    module = import_module("audio_constructor.desktop.methods." + operation)
    if getattr(module, "random", None) is random:
        module.random = fixture

source, output, method, encoded, extra = sys.argv[1:]
parameters = json.loads(encoded)
extra_path = {"merge": "extra_track_path", "overlay": "overlay_path", "insert_audio": "insert_audio_path"}
if method in extra_path:
    parameters[extra_path[method]] = extra
process_desktop(
    source,
    output,
    [Step(method, parameters)],
    settings={"quality": "320k", "lossless_intermediate": True, "rename_files": False},
)
