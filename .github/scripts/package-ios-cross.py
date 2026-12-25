"""@Description 用 Xcode 链接 Linux 生成的 iOS 核心库，校验并归档真机 IPA 和模拟器应用。
@FilePath .github/scripts/package-ios-cross.py
"""
import json
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[2]
TAURI = ROOT / "src-tauri"
MODULES = ("SwiftRs", "Tauri", "OpenerPlugin", "PermissionsPlugin")


def run(*args):
    subprocess.run(args, check=True)


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def native_flags(path):
    """只接收 rustc 声明的框架和系统库，不把下载的文本当作命令或任意编译参数。"""
    flags = path.read_text().strip()
    library = r"(?:-framework\s+[\w.]+|-l[\w.+-]+)"
    if not re.fullmatch(rf"{library}(?:\s+{library})*", flags):
        raise ValueError(f"Unexpected native library list in {path}")
    # Swift 驱动会自动链接 libSystem，保留其余系统依赖的原始顺序。
    return [flag for flag in flags.split() if flag != "-lSystem"]


def build_executable(core, temp, binary, sdk, target):
    """依次编译 Swift 依赖和插件，使用 Tauri 的移动端入口启动内嵌前端。"""
    xcrun = ["xcrun", "--sdk", sdk]
    sdk_root = output(*xcrun, "--show-sdk-path")
    swift = [*xcrun, "swiftc", "-sdk", sdk_root, "-target", target]
    objects = []
    for module in MODULES:
        obj = temp / f"{module}.o"
        sources = sorted((core / module).rglob("*.swift"))
        if not sources:
            raise ValueError(f"Missing {module} sources")
        run(*swift, "-swift-version", "5", "-parse-as-library", "-O",
            "-whole-module-optimization", "-emit-module", "-emit-module-path", temp / f"{module}.swiftmodule",
            "-module-name", module, "-I", temp, "-emit-object", "-o", obj, *sources)
        objects.append(obj)

    main = temp / "main.c"
    # 在真实 SDK 上校验交叉编译使用的 CommonCrypto 函数声明。
    main.write_text("""#include <CommonCrypto/CommonRandom.h>
#include <stdint.h>
_Static_assert(kCCSuccess == 0, "kCCSuccess");
_Static_assert(__builtin_types_compatible_p(__typeof__(&CCRandomGenerateBytes),
               int32_t (*)(void *, size_t)), "CCRandomGenerateBytes");
extern void start_app(void);
int main(void) { start_app(); return 0; }
""")
    run(*xcrun, "clang", "-target", target, "-isysroot", sdk_root, "-c", main, "-o", temp / "main.o")
    run(*swift, temp / "main.o", *objects, core / "libautobackup_lib.a",
        *native_flags(core / "native-libs.txt"), "-Xlinker", "-dead_strip", "-Xlinker", "-no_adhoc_codesign",
        "-o", binary)


def write_bundle(app, config, minimum, simulator):
    """保留照片、相机、文件共享和局域网权限，按 iPhone 和 iPad 规格生成图标。"""
    with (TAURI / "Info.ios.plist").open("rb") as stream:
        info = plistlib.load(stream)
    name = config["productName"]
    info.update(
        CFBundleDisplayName=name, CFBundleName=name, CFBundleExecutable=name,
        CFBundleIdentifier=config["identifier"], CFBundlePackageType="APPL",
        CFBundleVersion=config["version"], CFBundleShortVersionString=config["version"],
        CFBundleInfoDictionaryVersion="6.0", MinimumOSVersion=minimum, LSRequiresIPhoneOS=True,
        CFBundleSupportedPlatforms=["iPhoneSimulator" if simulator else "iPhoneOS"],
        UIDeviceFamily=[1, 2], UILaunchScreen={},
        UISupportedInterfaceOrientations=["UIInterfaceOrientationPortrait", "UIInterfaceOrientationLandscapeLeft",
                                          "UIInterfaceOrientationLandscapeRight"],
    )
    for key, sizes in [("CFBundleIcons", [(60, 2), (60, 3)]), ("CFBundleIcons~ipad", [(76, 2), (83.5, 2)])]:
        icons = []
        for size, scale in sizes:
            icon = f"AppIcon{size}x{size}@{scale}x.png"
            pixels = str(int(size * scale))
            run("sips", "-z", pixels, pixels, TAURI / "icons/icon.png", "--out", app / icon)
            icons.append(icon)
        info[key] = {"CFBundlePrimaryIcon": {"CFBundleIconFiles": icons}}
    (app / "Info.plist").write_bytes(plistlib.dumps(info, fmt=plistlib.FMT_BINARY))


def package(simulator, destination):
    """真机包不含签名，模拟器包临时签名。两种目标均校验实际平台和插件入口。"""
    config = json.loads((TAURI / "tauri.conf.json").read_text())
    name = config["productName"]
    sdk = "iphonesimulator" if simulator else "iphoneos"
    suffix = "-sim" if simulator else ""
    core = ROOT / "target/ios-cross" / f"ios-core-aarch64-apple-ios{suffix}"
    minimum = (core / "minimum-version.txt").read_text().strip()
    target = f"arm64-apple-ios{minimum}" + ("-simulator" if simulator else "")
    with tempfile.TemporaryDirectory() as work:
        temp = Path(work)
        app = temp / ("." if simulator else "Payload") / f"{name}.app"
        app.mkdir(parents=True)
        binary = app / name
        build_executable(core, temp, binary, sdk, target)
        write_bundle(app, config, minimum, simulator)
        run("xcrun", "lipo", binary, "-verify_arch", "arm64")
        platform = "IOSSIMULATOR" if simulator else "IOS"
        if not re.search(rf"^\s*platform {platform}$", output("xcrun", "vtool", "-show-build", binary), re.M):
            raise ValueError(f"Expected {platform} in {binary}")
        symbols = output("xcrun", "nm", "-gU", binary).split()
        for symbol in ("_start_app", "_init_plugin_autobackup_permissions", "_init_plugin_opener"):
            if symbol not in symbols:
                raise ValueError(f"Missing {symbol}")
        if simulator:
            run("codesign", "--sign", "-", "--timestamp=none", app)
            run("codesign", "--verify", "--strict", app)
        filename = f"{name}-arm64-simulator.zip" if simulator else f"{name}-arm64-unsigned.ipa"
        path = destination / filename
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
            for entry in sorted(app.rglob("*")):
                if entry.is_file():
                    archive.write(entry, entry.relative_to(temp))
        with zipfile.ZipFile(path) as archive:
            info = archive.getinfo(str(binary.relative_to(temp)))
            if archive.testzip() or not ((info.external_attr >> 16) & 0o111):
                raise ValueError(f"Invalid archive or non-executable app in {path}")
        print(f"Verified {path} ({platform} arm64)")


if __name__ == "__main__":
    bundle = ROOT / "target/ios-bundle"
    bundle.mkdir(parents=True, exist_ok=True)
    package(False, bundle)
    package(True, bundle)
