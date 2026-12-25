"""Exercise the actual release staging script with isolated CI artifact trees."""
from pathlib import Path
import runpy
import tempfile
import unittest

stage = runpy.run_path(str(Path(__file__).resolve().parents[1] / ".github/scripts/stage-release.py"))["stage"]


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.output = self.root / "staged"
        self.packages = {}
        for platform, extensions in {
            "android-arm64-debug": ["apk"],
            "android-arm64-preview": ["apk"],
            "android-arm64-debug-aab": ["aab"],
            "ios-arm64-simulator": ["zip"],
            "ios-arm64-unsigned-ipa": ["ipa"],
            "linux-x64": ["deb", "rpm", "AppImage"],
            "macos-universal": ["dmg", "app.zip"],
            "windows-x64": ["exe", "msi"],
        }.items():
            directory = self.root / f"autobackup-{platform}" / "nested"
            directory.mkdir(parents=True)
            for extension in extensions:
                path = directory / f"installer.{extension}"
                path.write_bytes(extension.encode())
                self.packages[f"autobackup-{platform}.{extension}"] = path
        self.apk = self.packages["autobackup-android-arm64-debug.apk"]

    def test_all_platforms_keep_exact_names_and_content(self):
        stage(self.root, self.output)
        self.assertEqual({p.name: p.read_bytes() for p in self.output.iterdir()},
                         {name: path.read_bytes() for name, path in self.packages.items()})

    def assert_rejected(self):
        with self.assertRaises(SystemExit):
            stage(self.root, self.output)
        self.assertFalse(self.output.exists())

    def test_missing_macos_update(self):
        self.packages["autobackup-macos-universal.app.zip"].unlink()
        self.assert_rejected()

    def test_missing(self):
        self.apk.unlink()
        self.assert_rejected()

    def test_empty(self):
        self.apk.write_bytes(b"")
        self.assert_rejected()

    def test_ambiguous(self):
        self.apk.with_name("duplicate.apk").write_bytes(b"extra")
        self.assert_rejected()

    def test_update_manifest_matches_staged_apks(self):
        import hashlib
        import json
        manifest = runpy.run_path(str(Path(__file__).resolve().parents[1] / ".github/scripts/stage-release.py"))["manifest"]
        stage(self.root, self.output)
        manifest(self.output, "v0.1.0-preview.35", "12345")
        release = json.loads((self.output / "updates.json").read_text())
        self.assertEqual(release["tag_name"], "v0.1.0-preview.35")
        self.assertEqual(release["body"], "Build: https://github.com/qiphon/autobackup/actions/runs/12345")
        self.assertFalse(release["draft"])
        self.assertEqual(len(release["assets"]), len(self.packages))
        for asset in release["assets"]:
            data = self.packages[asset["name"]].read_bytes()
            self.assertEqual(asset["size"], len(data))
            self.assertEqual(asset["digest"], "sha256:" + hashlib.sha256(data).hexdigest())

    def test_signing_identity_in_manifest(self):
        import json
        from unittest.mock import patch
        manifest = runpy.run_path(str(Path(__file__).resolve().parents[1] / ".github/scripts/stage-release.py"))["manifest"]
        stage(self.root, self.output)
        with patch.dict("os.environ", {"CERTIFICATE": "a" * 64}):
            manifest(self.output, "v0.1.0-preview.40", "12346")
        body = json.loads((self.output / "updates.json").read_text())["body"]
        self.assertIn("Android-SHA256=" + "a" * 64, body.split())

    def test_blockmap_can_reuse_shifted_content(self):
        import random
        blocks = stage.__globals__["blocks"]
        data = random.Random(42).randbytes(2000000)
        old = dict((digest, size) for size,digest in blocks(data))
        new = blocks(b"changed" + data)
        self.assertEqual(sum(n for n,_ in new), len(data)+7)
        self.assertGreater(sum(n for n,h in new if old.get(h)==n), len(data)//2)

    def test_fine_map_recovers_scattered_edits(self):
        import json
        import random
        data = random.Random(17).randbytes(8 * 1024 * 1024)
        changed = bytearray(data)
        for pos in range(0, len(data), 65536):
            changed[pos] ^= 1
        self.output.mkdir()
        (self.output / "new.apk").write_bytes(changed)
        stage.__globals__["manifest"](self.output, "v1", "1")
        index = json.loads((self.output / "new.apk.blocks").read_text())
        self.assertEqual(index["blocks"], stage.__globals__["blocks"](changed))
        old = {h for _, h in stage.__globals__["blocks"](data, fine=True)}
        self.assertEqual(sum(n for n, _ in index["fine"]), len(data))
        self.assertGreater(sum(n for n, h in index["fine"] if h in old), len(data) // 2)

    def test_large_apk_uses_index_size_for_fine_blocks(self):
        import json
        self.output.mkdir()
        apk = self.output / "large.apk"
        with apk.open("wb") as stream:
            stream.truncate(222898887)
        stage.__globals__["manifest"](self.output, "v1", "1")
        raw = apk.with_suffix(".apk.blocks").read_bytes()
        self.assertLess(len(raw), 2 * 1024 * 1024)
        index = json.loads(raw)
        for key in ("blocks", "fine"):
            self.assertEqual(sum(n for n, _ in index[key]), apk.stat().st_size)
