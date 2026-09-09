// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "ClosureMenuBar",
    platforms: [
        .macOS(.v13)
    ],
    targets: [
        .executableTarget(
            name: "ClosureMenuBar",
            path: "Sources/ClosureMenuBar"
        ),
        .testTarget(
            name: "ClosureMenuBarTests",
            dependencies: ["ClosureMenuBar"],
            path: "Tests/ClosureMenuBarTests"
        ),
    ]
)
