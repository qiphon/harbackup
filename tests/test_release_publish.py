"""@Description 验证各平台独立到达、补发及中途失败时的 Release 行为。
@FilePath tests/test_release_publish.py
"""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / ".github/scripts/stage-release.py"
PUBLISH = runpy.run_path(str(SCRIPT))["publish"]


class PublishTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.release = None
        self.uploaded = {}
        self.ids = {}
        self.fail_rename = False
        self.calls = []
        self.failed_asset = None
        self.enterContext(patch.dict(os.environ, GITHUB_REF_TYPE="branch", GITHUB_RUN_NUMBER="42",
                                     GITHUB_SHA="abc", GITHUB_RUN_ID="101", GITHUB_REPOSITORY="qiphon/autobackup",
                                     GITHUB_STEP_SUMMARY=str(self.root / "summary"), CERTIFICATE="a" * 64))
        self.enterContext(patch.dict(PUBLISH.__globals__, gh=self.gh))

    def gh(self, *args):
        self.calls.append(args)
        if args[:2] == ("release", "view"):
            if self.release is None:
                raise subprocess.CalledProcessError(1, args)
            return '{"databaseId": 7}'
        if args[:2] == ("release", "create"):
            self.assertIsNone(self.release)
            self.assertIn("--draft", args)
            self.release = dict(tag_name=args[2], body=args[args.index("--notes") + 1],
                                html_url="https://example.com/release", draft=True)
        elif args[:2] == ("api", "--method"):
            key = next(name for name, url in self.ids.items() if url == args[3])
            if args[2] == "PATCH":
                if key == "updates.pending.json" and self.fail_rename:
                    raise subprocess.CalledProcessError(1, args)
                name = args[-1].removeprefix("name=")
                self.assertNotIn(name, self.uploaded)
                self.ids[name] = self.ids.pop(key)
                self.uploaded[name] = self.uploaded.pop(key)
            else:
                self.assertEqual(args[2], "DELETE")
                del self.ids[key], self.uploaded[key]
        elif args[0] == "api":
            assets = [dict(name=name, id=self.ids[name], url=self.ids[name], size=len(data), state="uploaded",
                           digest="sha256:" + hashlib.sha256(data).hexdigest())
                      for name, data in self.uploaded.items()]
            return json.dumps(dict(self.release, assets=assets))
        elif args[:2] == ("release", "upload"):
            path = Path(args[3])
            if self.failed_asset == path.name:
                raise subprocess.CalledProcessError(1, args)
            if path.name in self.uploaded:
                self.assertEqual(path.name, "updates.pending.json")
                self.assertIn("--clobber", args)
            self.ids[path.name] = str(len(self.calls))
            self.uploaded[path.name] = path.read_bytes()
        elif args[:2] == ("release", "edit"):
            self.assertIn("updates.json", self.uploaded)
            self.release.update(body=args[args.index("--notes") + 1], draft=False)
        else:
            self.fail(args)

    def publish(self, system, artifacts):
        folder = Path(tempfile.mkdtemp(dir=self.root))
        for artifact, files in artifacts.items():
            directory = folder / "downloads" / artifact
            directory.mkdir(parents=True)
            for name, data in files.items():
                (directory / name).write_bytes(data)
        PUBLISH(system, folder / "downloads", folder / "assets")
        return json.loads(self.uploaded["updates.json"])

    def test_out_of_order_platforms_keep_packages_and_android_fingerprint(self):
        windows = {"msi": {"a.msi": b"msi"}, "nsis": {"a.exe": b"exe"}}
        first = self.publish("windows", windows)
        self.assertEqual(len(first["assets"]), 2)
        self.assertFalse(self.release["draft"])
        self.assertTrue(first["tag_name"].endswith("-preview.42"))
        self.assertNotIn("Android-SHA256", first["body"])
        self.assertIn("--prerelease", self.calls[1])
        self.assertIn("--target", self.calls[1])
        self.publish("android", {
            "autobackup-android-arm64-debug": {"app.apk": bytes(70000)},
            "autobackup-android-arm64-debug-aab": {"app.aab": b"bundle"},
            "autobackup-android-arm64-preview": {"app.apk": b"preview"},
        })
        self.assertIn("autobackup-android-arm64-debug.apk.blocks", self.uploaded)
        self.publish("linux", {"": {"a.deb": b"d", "a.rpm": b"r", "a.AppImage": b"a"}})
        self.publish("macos", {"": {"AutoBackup.app.zip": b"zip", "app.dmg": b"dmg"}})
        last = self.publish("ios", {
            "autobackup-ios-arm64-simulator": {"app.zip": b"sim"},
            "autobackup-ios-arm64-unsigned-ipa": {"app.ipa": b"ipa"},
        })
        self.assertEqual(last["body"], self.release["body"])
        self.assertIn("Android-SHA256=" + "a" * 64, last["body"].split())
        self.assertEqual(len(last["assets"]), 12)
        for asset in last["assets"]:
            data = self.uploaded[asset["name"]]
            self.assertEqual(asset["digest"], "sha256:" + hashlib.sha256(data).hexdigest())
        before = len(self.calls)
        self.assertEqual(self.publish("windows", windows), last)
        self.assertFalse(any(c[1] == "upload" for c in self.calls[before:]))

    def test_failed_upload_does_not_block_another_platform_and_retry_resumes(self):
        self.failed_asset = "autobackup-windows-x64.msi"
        windows = {"": {"a.msi": b"msi", "a.exe": b"exe"}}
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish("windows", windows)
        self.assertTrue(self.release["draft"])
        self.assertIn("autobackup-windows-x64.exe", self.uploaded)
        self.failed_asset = None
        other = self.publish("macos", {"": {"a.dmg": b"dmg", "AutoBackup.app.zip": b"zip"}})
        self.assertEqual(len(other["assets"]), 2)
        self.assertEqual(len(self.publish("windows", windows)["assets"]), 4)
        with self.assertRaisesRegex(SystemExit, "Conflicting"):
            self.publish("windows", {"": {"a.msi": b"changed", "a.exe": b"exe"}})

    def test_manifest_switch_rolls_back_and_retry_keeps_both_platforms(self):
        first = self.publish("windows", {"": {"a.exe": b"e", "a.msi": b"m"}})
        macos = {"": {"a.dmg": b"dmg", "a.app.zip": b"zip"}}
        self.fail_rename = True
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish("macos", macos)
        self.assertEqual(json.loads(self.uploaded["updates.json"]), first)
        self.fail_rename = False
        self.assertEqual(len(self.publish("macos", macos)["assets"]), 4)
        self.assertEqual([n for n in self.uploaded if n.endswith(".json")], ["updates.json"])

    def test_platform_must_be_complete_before_any_remote_write(self):
        with self.assertRaises(SystemExit):
            self.publish("macos", {"": {"a.dmg": b"dmg"}})
        with self.assertRaises(SystemExit):
            self.publish("unknown", {})
        with self.assertRaises(SystemExit):
            self.publish("ios", {"autobackup-ios-arm64-simulator": {"app.zip": b"sim"}})
        self.assertEqual(self.calls, [])

    def test_tag_validation_and_run_isolation(self):
        assets = {"": {"a.msi": b"msi", "a.exe": b"exe"}}
        os.environ.update(GITHUB_REF_TYPE="tag", GITHUB_REF_NAME="v0.0.0-invalid")
        with self.assertRaisesRegex(SystemExit, "version"):
            self.publish("windows", assets)
        self.assertEqual(self.calls, [])
        version = json.loads((SCRIPT.parents[2] / "src-tauri/tauri.conf.json").read_text())["version"]
        os.environ["GITHUB_REF_NAME"] = f"v{version}"
        self.publish("windows", assets)
        self.assertIn("--verify-tag", self.calls[1])
        self.assertNotIn("--prerelease", self.calls[1])
        os.environ["GITHUB_RUN_ID"] = "102"
        with self.assertRaisesRegex(SystemExit, "different workflow"):
            self.publish("macos", {"": {"a.dmg": b"dmg", "a.app.zip": b"zip"}})
