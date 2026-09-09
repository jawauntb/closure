import Foundation

enum ClosureCLIError: Error {
    case binaryNotFound
    case processFailed(status: Int32, stderr: String)
    case decodeFailed(Error)
}

/// Shells out to the `closure` CLI and parses its `--json` output.
///
/// This is the entire "backend": the CLI (`packages/cli`) is the one and
/// only source of truth for search, scoring, and tiering. This type never
/// re-implements any of that — it just finds the binary, runs it, and
/// decodes the JSON array it prints.
struct ClosureCLI {
    /// Extra locations to check beyond `$PATH`, per the brief: "if it can
    /// find the closure binary on PATH or at /usr/local/bin/closure, it just
    /// works." `/opt/homebrew/bin` is included too since GUI apps launched
    /// by launchd/Finder often get a minimal PATH that omits it on Apple
    /// Silicon Macs even when a login shell would find it.
    static let fallbackPaths = [
        "/usr/local/bin/closure",
        "/opt/homebrew/bin/closure",
    ]

    let binaryPath: String?
    let environment: [String: String]

    init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        self.environment = environment
        self.binaryPath = Self.resolveBinary(environment: environment)
    }

    var isAvailable: Bool { binaryPath != nil }

    static func resolveBinary(
        environment: [String: String],
        fileManager: FileManager = .default
    ) -> String? {
        let path = environment["PATH"] ?? ""
        for dir in path.split(separator: ":") {
            let candidate = "\(dir)/closure"
            if fileManager.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        for candidate in fallbackPaths {
            if fileManager.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    /// Runs `closure search "<query>" --tier all --json --limit <limit>` and
    /// decodes the resulting JSON array.
    func search(query: String, limit: Int = 25) async throws -> [SearchHit] {
        guard let binaryPath else { throw ClosureCLIError.binaryNotFound }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: binaryPath)
        process.arguments = [
            "search", query,
            "--tier", "all",
            "--json",
            "--limit", String(limit),
        ]
        process.environment = environment

        let stdout = Pipe()
        let stderr = Pipe()
        process.standardOutput = stdout
        process.standardError = stderr

        return try await withCheckedThrowingContinuation { continuation in
            process.terminationHandler = { proc in
                let outData = stdout.fileHandleForReading.readDataToEndOfFile()
                let errData = stderr.fileHandleForReading.readDataToEndOfFile()
                if proc.terminationStatus != 0 {
                    let message = String(data: errData, encoding: .utf8) ?? ""
                    continuation.resume(throwing: ClosureCLIError.processFailed(
                        status: proc.terminationStatus,
                        stderr: message
                    ))
                    return
                }
                do {
                    let hits = try Self.parse(stdout: outData)
                    continuation.resume(returning: hits)
                } catch {
                    continuation.resume(throwing: ClosureCLIError.decodeFailed(error))
                }
            }
            do {
                try process.run()
            } catch {
                continuation.resume(throwing: error)
            }
        }
    }

    /// Decodes `closure search --json` stdout into `[SearchHit]`. Broken out
    /// as a pure function so it's directly unit-testable without spawning a
    /// process (see `ClosureCLITests`).
    static func parse(stdout data: Data) throws -> [SearchHit] {
        let trimmed = data.isEmpty ? Data("[]".utf8) : data
        return try JSONDecoder().decode([SearchHit].self, from: trimmed)
    }
}
