"""Regression test the shipped Android Cargo settings on a small native library."""
from pathlib import Path
import os
import sys
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(all(shutil.which(tool) for tool in ("cargo", "readelf", "unzip", "bash"))
                     and sys.platform == "linux", "requires Linux Rust tools")
class AndroidPayloadTests(unittest.TestCase):
    def test_ci_strips_static_symbols_and_preserves_dynamic_exports(self):
        workflow = (ROOT / ".github/upstream/ci.yml").read_text()
        android = workflow.split("\n  android:\n", 1)[1].split("    runs-on:", 1)[0]
        settings = dict(re.findall(r'^      (CARGO_[A-Z_]+): "([^"]+)"', android, re.M))
        self.assertEqual(settings["CARGO_PROFILE_DEV_DEBUG"], "0")
        self.assertEqual(settings["CARGO_PROFILE_DEV_STRIP"], "symbols")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "Cargo.toml").write_text(
                '[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n'
                '[lib]\ncrate-type=["cdylib"]\npath="lib.rs"\n')
            (root / "lib.rs").write_text('#[no_mangle] pub extern "C" fn probe() -> u32 { 42 }')
            sizes = []
            for name, flags in [("debug", {"CARGO_PROFILE_DEV_DEBUG": "2", "CARGO_PROFILE_DEV_STRIP": "none"}),
                                ("compact", settings)]:
                target = root / name
                subprocess.run(["cargo", "build", "--offline", "--target-dir", str(target)],
                               cwd=root, env={**os.environ, **flags}, check=True)
                lib = target / "debug/libprobe.so"
                sizes.append(lib.stat().st_size)
                apk = root / "test.apk"
                with zipfile.ZipFile(apk, "w") as archive:
                    archive.write(lib, "lib/arm64-v8a/libautobackup_lib.so")
                result = subprocess.run(["bash", ".github/scripts/check-apk-library.sh", str(apk)],
                                        cwd=ROOT, capture_output=True, text=True)
                if name == "debug":
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("debug data", result.stdout)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
                    self.assertIn(" probe", subprocess.check_output(
                        ["readelf", "--dyn-syms", "-W", str(lib)], text=True))
            self.assertLess(sizes[1], sizes[0])
