import Foundation

/// One row of `closure search --json` output.
///
/// Mirrors the object shape written by `cmdSearch` in
/// `packages/cli/src/run.ts`:
///
///   { id, score, tier, kind, title, source, why, snippet }
///
/// The CLI is the source of truth for search (matching, scoring, tiering).
/// This app never re-implements search — it only decodes what the CLI prints.
struct SearchHit: Codable, Identifiable, Equatable {
    let id: String
    let score: Double
    let tier: String
    let kind: String
    let title: String
    let source: String
    let why: String?
    let snippet: String

    /// Path to the underlying record on disk: `~/.closure/store/<tier>/<id>.md`
    /// (or `$CLOSURE_STORE/<tier>/<id>.md` when that env var is set), matching
    /// `resolveStoreRoot` in `packages/cli/src/daemon.ts`.
    func recordURL(storeRoot: URL = ClosureStore.resolveRoot()) -> URL {
        storeRoot
            .appendingPathComponent(tier, isDirectory: true)
            .appendingPathComponent("\(id).md", isDirectory: false)
    }

    /// A short, human source badge derived from the CLI's descriptive
    /// `source` string, e.g. "text · via superwhisper · ~/Documents/..."
    /// becomes "superwhisper". Falls back to `kind` when no "via X" segment
    /// is present.
    var sourceBadge: String {
        if let viaRange = source.range(of: "via ") {
            let afterVia = source[viaRange.upperBound...]
            let stopAtDot = afterVia.range(of: " ·")?.lowerBound ?? afterVia.endIndex
            let token = afterVia[afterVia.startIndex..<stopAtDot].trimmingCharacters(in: .whitespaces)
            if !token.isEmpty {
                return token
            }
        }
        return kind
    }

    /// Title, clipped to roughly 80 characters, as specified.
    var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count <= 80 {
            return trimmed
        }
        let clipped = trimmed.prefix(80)
        return "\(clipped)…"
    }
}

/// Where the Closure store lives on disk.
enum ClosureStore {
    static func resolveRoot(environment: [String: String] = ProcessInfo.processInfo.environment) -> URL {
        if let override = environment["CLOSURE_STORE"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
            .appendingPathComponent(".closure", isDirectory: true)
            .appendingPathComponent("store", isDirectory: true)
    }
}
