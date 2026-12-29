"""Exercise CI's Android dependency retry policy without downloading artifacts."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / ".github/scripts/retry-android-dependencies.sh"


class AndroidDependencyTests(unittest.TestCase):
    def run_attempts(self, error, succeed_on=0):
        with tempfile.TemporaryDirectory() as tmp:
            sleep = Path(tmp) / "sleep"
            sleep.write_text('#!/bin/sh\necho "wait $1"\n')
            sleep.chmod(0o755)
            command = '''
                echo attempt >> "$RUNNER_TEMP/attempts"
                if [[ $(wc -l < "$RUNNER_TEMP/attempts") == "$1" ]]; then exit 0; fi
                echo "$2" >&2
                exit 42
            '''
            result = subprocess.run(
                ["bash", SCRIPT, "bash", "-c", command, "gradle", str(succeed_on), error],
                env=dict(os.environ, RUNNER_TEMP=tmp, PATH=tmp + os.pathsep + os.environ["PATH"]),
                capture_output=True, text=True, timeout=5,
            )
            return result.returncode, result.stdout.splitlines()

    def test_transient_download_error_recovers(self):
        error = "Received status code 429 from server"
        self.assertEqual(self.run_attempts(error, 2), (0, [error, "wait 30"]))

    def test_persistent_outage_stops_after_three_attempts(self):
        error = "Read timed out"
        self.assertEqual(self.run_attempts(error), (42, [error, "wait 30", error, "wait 60", error]))

    def test_checksum_and_compiler_failures_are_immediate(self):
        for error in ["Robolectric SDK checksum mismatch", "Compilation error"]:
            self.assertEqual(self.run_attempts(error), (42, [error]))
