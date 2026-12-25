// swift-tools-version:5.3
import PackageDescription

let package = Package(
    name: "tauri-plugin-autobackup-permissions",
    platforms: [.iOS(.v13)],
    products: [
        .library(name: "tauri-plugin-autobackup-permissions", type: .static,
                 targets: ["PermissionsPlugin"])
    ],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .target(name: "PermissionsPlugin", dependencies: [.byName(name: "Tauri")], path: "Sources")
    ]
)
