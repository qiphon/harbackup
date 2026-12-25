"""@Description 按平台校验、归档并发布同一构建的安装包。
@FilePath .github/scripts/stage-release.py
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

PACKAGES = {
    "android-arm64-preview": (".apk",),
    "android-arm64-debug": (".apk",),
    "android-arm64-debug-aab": (".aab",),
    "ios-arm64-simulator": (".zip",),
    "ios-arm64-unsigned-ipa": (".ipa",),
    "macos-universal": (".dmg", ".app.zip"),
    "windows-x64": (".msi", ".exe"),
    "linux-x64": (".deb", ".rpm", ".AppImage"),
}

PLATFORMS = {key.split("-")[0] for key in PACKAGES}


def artifacts_for(system):
    if system is not None and system not in PLATFORMS:
        raise SystemExit(f"Unknown platform: {system}")
    for platform, extensions in PACKAGES.items():
        if system is None or platform.startswith(system + "-"):
            yield platform, extensions


def stage(downloads: Path, output: Path, system=None) -> None:
    packages = []
    required = list(artifacts_for(system))
    for platform, extensions in required:
        source_dir = downloads / f"autobackup-{platform}"
        # download-artifact v7 仅匹配一个归档时会直接解压到下载目录。
        if len(required) == 1 and not source_dir.exists():
            source_dir = downloads
        for extension in extensions:
            matches = [p for p in source_dir.rglob(f"*{extension}") if p.is_file()]
            if len(matches) != 1 or matches[0].stat().st_size == 0:
                raise SystemExit(f"Expected one nonempty {extension} in {source_dir}, found {matches}")
            packages.append((matches[0], f"autobackup-{platform}{extension}"))

    output.mkdir()
    for source, name in packages:
        shutil.copyfile(source, output / name)


FINE_MARKER = re.compile(rb"\x55[\xa8-\xaf]")


def blocks(data: bytes, fine=False):
    """Content-defined boundaries shared with Android's ApkBlocks."""
    result = []
    start = 0
    while start < len(data):
        limit = min(len(data), start + (65536 if fine else 524288))
        match = FINE_MARKER.search(data, start + 4096, limit) if fine else None
        marker = (match.start() if match else -1) if fine else data.find(b"\x55\xaa", start + 65536, limit)
        end = limit if marker < 0 else marker + 2
        result.append([end - start, hashlib.sha256(data[start:end]).hexdigest()])
        start = end
    return result


def create_blockmaps(output: Path) -> None:
    for apk in output.glob("*.apk"):
        if apk.stat().st_size >= 65536:
            data = apk.read_bytes()
            index = dict(version=1, size=len(data), blocks=blocks(data))
            index["fine"] = blocks(data, fine=True)
            encoded = json.dumps(index, separators=(",", ":"))
            if len(encoded) >= 2 * 1024 * 1024:
                index.pop("fine", None)
                encoded = json.dumps(index, separators=(",", ":"))
            apk.with_suffix(".apk.blocks").write_text(encoded)


def metadata(path):
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    return dict(name=path.name, size=path.stat().st_size, state="uploaded", digest="sha256:" + digest)


def build_url(run_id):
    return f"https://github.com/{os.environ.get('GITHUB_REPOSITORY', 'qiphon/autobackup')}/actions/runs/{run_id}"


def write_manifest(output, tag, body, assets):
    release = dict(tag_name=tag, draft=False, assets=assets, body=body)
    path = output / "updates.json"
    path.write_text(json.dumps(release))
    return path


def manifest(output: Path, tag: str, run_id: str) -> None:
    create_blockmaps(output)
    body = f"Build: {build_url(run_id)}"
    if os.environ.get("CERTIFICATE"):
        body += " Android-SHA256=" + os.environ["CERTIFICATE"]
    assets = [metadata(p) for p in sorted(output.iterdir()) if p.name != "updates.json" and p.suffix != ".blocks"]
    write_manifest(output, tag, body, assets)


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True).strip()


def release_tag(version):
    if os.environ["GITHUB_REF_TYPE"] != "tag":
        return f"v{version}-preview.{os.environ['GITHUB_RUN_NUMBER']}"
    tag = os.environ["GITHUB_REF_NAME"]
    if tag != f"v{version}" and not tag.startswith(f"v{version}-"):
        raise SystemExit(f"Release tag must match app version {version}")
    return tag


def fetch_release(tag, url):
    """只复用本次运行的 Release，重跑发布任务不得混入同名标签的其他构建。"""
    view = ["release", "view", tag, "--json", "databaseId"]
    try:
        result = gh(*view)
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        flags = ["--verify-tag"] if os.environ["GITHUB_REF_TYPE"] == "tag" else ["--target", os.environ["GITHUB_SHA"]]
        if "-" in tag:
            flags.append("--prerelease")
        gh("release", "create", tag, *flags, "--draft", "--title", f"AutoBackup {tag}",
           "--notes", f"AutoBackup installers · Build: {url}")
        result = gh(*view)
    endpoint = "repos/{owner}/{repo}/releases/" + str(json.loads(result)["databaseId"])
    release = json.loads(gh("api", endpoint))
    if release["tag_name"] != tag or url not in (release["body"] or "").split():
        raise SystemExit("Release belongs to a different workflow run")
    return endpoint, release


def verified(asset, expected):
    return bool(asset) and all(asset.get(key) == value for key, value in expected.items())


def complete_packages(remote, body):
    """从 Release 重建清单，跳过其他任务中断时只传了一部分的安装包。"""
    packages = []
    for system in sorted(PLATFORMS):
        names = [f"autobackup-{artifact}{ext}" for artifact, exts in artifacts_for(system) for ext in exts]
        if system == "android" and "Android-SHA256=" not in body:
            continue
        if all(name in remote and remote[name]["state"] == "uploaded" and remote[name]["size"] > 0
               and re.fullmatch("sha256:[0-9a-f]{64}", remote[name].get("digest") or "") for name in names):
            packages.extend({key: remote[name][key] for key in ("name", "size", "state", "digest")}
                            for name in names)
    return packages


def release_notes(system, body):
    if system == "android":
        certificate = os.environ["CERTIFICATE"]
        if not re.fullmatch("[0-9a-f]{64}", certificate):
            raise SystemExit("Invalid Android certificate fingerprint")
        note = f"Android-SHA256={certificate}"
        if "Android-SHA256=" not in body:
            body += f"\n{note} Android debug APK/AAB"
        elif note not in body.split():
            raise SystemExit("Android certificate differs from the published build")
    if system == "ios" and "unsigned iOS IPA" not in body:
        body += "\nunsigned iOS IPA and simulator ZIP"

    return body


def fetch_assets(endpoint):
    return {a["name"]: a for a in json.loads(gh("api", endpoint))["assets"]}


def publish_manifest(tag, endpoint, remote, path):
    """先传完新清单再切换名称，上传中断不影响已发布平台。"""
    expected = metadata(path)
    current = remote.get(path.name)
    if verified(current, expected):
        return
    if not current:
        gh("release", "upload", tag, str(path))
    else:
        candidate = path.with_name("updates.pending.json")
        path.rename(candidate)
        gh("release", "upload", tag, str(candidate), "--clobber")
        pending = fetch_assets(endpoint).get(candidate.name)
        if not verified(pending, dict(expected, name=candidate.name)):
            raise SystemExit("Failed to verify pending manifest")

        def rename(asset, name):
            gh("api", "--method", "PATCH", asset["url"], "-f", f"name={name}")

        rename(current, f"updates-{current['id']}.previous.json")
        try:
            rename(pending, path.name)
        except subprocess.CalledProcessError:
            rename(current, path.name)
            raise
        gh("api", "--method", "DELETE", current["url"])
    if not verified(fetch_assets(endpoint).get(path.name), expected):
        raise SystemExit("Failed to verify updates.json")


def publish(system, downloads, output):
    stage(downloads, output, system)
    config = Path(__file__).resolve().parents[2] / "src-tauri/tauri.conf.json"
    tag = release_tag(json.loads(config.read_text())["version"])
    url = build_url(os.environ["GITHUB_RUN_ID"])
    create_blockmaps(output)
    files = {p.name: metadata(p) for p in sorted(output.iterdir())}
    endpoint, release = fetch_release(tag, url)
    body = release_notes(system, release["body"])

    # 只补传缺失的文件。同名但摘要不同的安装包不能被另一轮重试覆盖。
    existing = {a["name"]: a for a in release["assets"]}
    for name, expected in files.items():
        if name in existing and not verified(existing[name], expected):
            raise SystemExit(f"Conflicting Release asset: {name}")
    for name in files:
        if name not in existing:
            gh("release", "upload", tag, str(output / name))

    remote = fetch_assets(endpoint)
    for name, expected in files.items():
        if not verified(remote.get(name), expected):
            raise SystemExit(f"Failed to verify uploaded asset: {name}")
    assets = complete_packages(remote, body)
    path = write_manifest(output, tag, body, assets)
    publish_manifest(tag, endpoint, remote, path)
    if release["draft"] or release["body"] != body:
        gh("release", "edit", tag, "--notes", body, "--draft=false")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        print(f'{system}: {release["html_url"]}', file=summary)


if __name__ == "__main__":
    if sys.argv[1] == "--publish":
        publish(sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4]))
    elif sys.argv[1] == "--manifest":
        manifest(Path(sys.argv[2]), sys.argv[3], sys.argv[4])
    else:
        stage(Path(sys.argv[1]), Path(sys.argv[2]))
