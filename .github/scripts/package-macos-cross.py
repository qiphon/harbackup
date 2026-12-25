"""@Description 在 Linux 上合并两个 macOS 可执行文件，生成独立试用的通用包。
@FilePath .github/scripts/package-macos-cross.py
"""
import json
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import zipfile


def bundle(slices, app):
    """保留项目声明的局域网权限和 Bonjour 服务，组装好所有资源后再签名。"""
    tauri = Path(__file__).resolve().parents[2] / "src-tauri"
    config = json.loads((tauri / "tauri.conf.json").read_text())
    contents = app / "Contents"
    executable = contents / "MacOS/autobackup"
    executable.parent.mkdir(parents=True)
    (contents / "Resources").mkdir()
    shutil.copyfile(tauri / "icons/icon.icns", contents / "Resources/icon.icns")
    info = plistlib.loads((tauri / "Info.plist").read_bytes())
    info.update(CFBundleIdentifier=config["identifier"], CFBundleName=config["productName"],
                CFBundleDisplayName=config["productName"], CFBundleExecutable=executable.name,
                CFBundleVersion=config["version"], CFBundleShortVersionString=config["version"],
                CFBundleIconFile="icon.icns", CFBundlePackageType="APPL", CFBundleInfoDictionaryVersion="6.0",
                LSMinimumSystemVersion="11.0", NSHighResolutionCapable=True)
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))
    binaries = [slices / f"autobackup-{arch}" for arch in ("x86_64", "arm64")]
    subprocess.run(["rcodesign", "macho-universal-create", "--output", executable, *binaries], check=True)
    executable.chmod(0o755)
    subprocess.run(["rcodesign", "sign", app], check=True)
    result = subprocess.check_output(["file", "-b", executable], text=True)
    print(result)
    if not all(value in result for value in ("Mach-O", "arm64", "x86_64")):
        raise SystemExit("Expected both macOS architectures")
    if not (contents / "_CodeSignature/CodeResources").is_file():
        raise SystemExit("Missing signed resource manifest")


def package(slices, output):
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        volume = Path(temp) / "volume"
        app = volume / "AutoBackup.app"
        bundle(slices, app)
        with zipfile.ZipFile(output / "AutoBackup.app.zip", "w", zipfile.ZIP_DEFLATED) as archive:
            for path in sorted(app.rglob("*")):
                if path.is_file():
                    archive.write(path, path.relative_to(volume))
        (volume / "Applications").symlink_to("/Applications")
        raw = Path(temp) / "volume.iso"
        image = output / "AutoBackup-universal.dmg"
        subprocess.run(["genisoimage", "-quiet", "-R", "-D", "-l", "-no-pad", "-V", "AutoBackup",
                        "-o", raw, volume], check=True)
        subprocess.run(["dmg", raw, image], check=True)
        with image.open("rb") as stream:
            stream.seek(-512, 2)
            if stream.read(4) != b"koly":
                raise SystemExit("Invalid UDIF footer")


if __name__ == "__main__":
    package(Path("slices"), Path("cross-bundle"))
