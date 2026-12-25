"""Run the installer with stand-ins for macOS commands on Linux CI."""
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
import zipfile


class MacUpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.exe = self.root / "My App.app/Contents/MacOS/autobackup"
        self.exe.parent.mkdir(parents=True)
        self.exe.write_text("old")
        with zipfile.ZipFile(self.root / "update.zip", "w") as archive:
            entry = zipfile.ZipInfo("AutoBackup.app/Contents/MacOS/autobackup")
            entry.external_attr = 0o100755 << 16
            archive.writestr(entry, "new")
        self.log = self.root / "launch"
        for name, body in {
            "ditto": 'test "$1 $2" = "-x -k" && unzip -q "$3" -d "$4"',
            "PlistBuddy": 'case "$2" in *Identifier) echo com.qiphon.autobackup;; *) echo autobackup;; esac',
            "codesign": 'test "$1" != --verify || test "$MODE" != bad',
            "open": """test "$1" = -n || exit 1
version=$(cat "$2/Contents/MacOS/autobackup")
echo "$version" >> "$LOG"
test "$MODE" != rollback || test "$version" = old""",
        }.items():
            tool = self.root / name
            tool.write_text("#!/bin/bash\n" + body + "\n")
            tool.chmod(0o755)

    def install(self, mode, pid=99999999):
        path = Path(__file__).resolve().parents[1] / "src-tauri/src/macos-update.sh"
        script = path.read_text().replace("export PATH=", 'export PATH="$BIN":').replace(
            "/usr/libexec/PlistBuddy", "PlistBuddy")
        return subprocess.run(
            ["bash", "-c", script, "update", self.root / "update.zip", self.exe, str(pid)],
            env=dict(os.environ, BIN=str(self.root), LOG=str(self.log), MODE=mode),
            capture_output=True, timeout=5)

    def test_relaunch_waits_for_running_application(self):
        with subprocess.Popen(["sleep", "10"]) as running:
            try:
                result = self.install("success", running.pid)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.exe.read_text(), "new")
                self.assertFalse(self.log.exists())
            finally:
                running.terminate()
        deadline = time.monotonic() + 3
        while any(self.root.glob(".autobackup-update.*")) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.log.read_text().splitlines(), ["new"])

    def test_restart_and_rollback(self):
        for mode, launches in [("rollback", ["new", "old"]), ("success", ["new"])]:
            with self.subTest(mode=mode):
                self.log.unlink(missing_ok=True)
                result = self.install(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                deadline = time.monotonic() + 3
                while any(self.root.glob(".autobackup-update.*")) and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertEqual(self.log.read_text().splitlines(), launches)
                self.assertEqual(self.exe.read_text(), launches[-1])

    def test_invalid_signature_preserves_app(self):
        self.assertNotEqual(self.install("bad").returncode, 0)
        self.assertEqual(self.exe.read_text(), "old")
        self.assertFalse(self.log.exists())
