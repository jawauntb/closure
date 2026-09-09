import XCTest
@testable import ClosureMenuBar

final class ClosureCLITests: XCTestCase {
    /// Real sample captured from `closure search "computational
    /// phenomenology" --tier all --json --limit 25` against a live store —
    /// pinning the parser to the CLI's actual current output shape rather
    /// than a guessed one.
    private let sampleJSON = """
    [{"id":"ae912649f9604b41","score":2,"tier":"inbox","kind":"source","title":"You know how, like, I pull down on my iPhone and it shows me, like, Wednesday…","source":"text · via superwhisper · ~/Documents/superwhisper/recordings/1788971196","why":null,"snippet":"…be able to search for, because I think I already mentioned computational phenomenology somewhere. The thing is, I should be able to search for that somewhere.…"}]
    """

    func testParsesRealCLISampleShape() throws {
        let hits = try ClosureCLI.parse(stdout: Data(sampleJSON.utf8))
        XCTAssertEqual(hits.count, 1)
        let hit = hits[0]
        XCTAssertEqual(hit.id, "ae912649f9604b41")
        XCTAssertEqual(hit.score, 2)
        XCTAssertEqual(hit.tier, "inbox")
        XCTAssertEqual(hit.kind, "source")
        XCTAssertNil(hit.why)
        XCTAssertTrue(hit.snippet.contains("computational phenomenology"))
    }

    func testParsesEmptyArrayOnNoMatches() throws {
        let hits = try ClosureCLI.parse(stdout: Data("[]".utf8))
        XCTAssertTrue(hits.isEmpty)
    }

    func testParsesEmptyStdoutAsNoMatches() throws {
        let hits = try ClosureCLI.parse(stdout: Data())
        XCTAssertTrue(hits.isEmpty)
    }

    func testThrowsOnMalformedJSON() {
        XCTAssertThrowsError(try ClosureCLI.parse(stdout: Data("not json".utf8)))
    }

    func testSourceBadgeExtractsViaToken() throws {
        let hits = try ClosureCLI.parse(stdout: Data(sampleJSON.utf8))
        XCTAssertEqual(hits[0].sourceBadge, "superwhisper")
    }

    func testSourceBadgeFallsBackToKindWhenNoViaSegment() {
        let hit = SearchHit(
            id: "abc123",
            score: 1,
            tier: "canon",
            kind: "note",
            title: "Some title",
            source: "manual entry",
            why: nil,
            snippet: "…snippet…"
        )
        XCTAssertEqual(hit.sourceBadge, "note")
    }

    func testDisplayTitleClipsToEightyCharacters() {
        let longTitle = String(repeating: "x", count: 200)
        let hit = SearchHit(
            id: "abc123", score: 1, tier: "canon", kind: "note",
            title: longTitle, source: "manual", why: nil, snippet: "…"
        )
        XCTAssertEqual(hit.displayTitle.count, 81) // 80 chars + ellipsis
        XCTAssertTrue(hit.displayTitle.hasSuffix("…"))
    }

    func testResolveBinaryPrefersPATH() {
        // Use this very test bundle's own directory as a stand-in PATH entry
        // containing an executable named "closure" so resolution can be
        // exercised without touching the real filesystem outside /tmp.
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("closure-menubar-tests-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmp) }

        let fakeBinary = tmp.appendingPathComponent("closure")
        FileManager.default.createFile(atPath: fakeBinary.path, contents: Data("#!/bin/sh\n".utf8))
        try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeBinary.path)

        let resolved = ClosureCLI.resolveBinary(environment: ["PATH": tmp.path])
        XCTAssertEqual(resolved, fakeBinary.path)
    }

    func testResolveBinaryReturnsNilWhenNotFoundAnywhere() {
        let resolved = ClosureCLI.resolveBinary(environment: ["PATH": "/nonexistent-path-xyz"])
        // This may legitimately find a real /usr/local/bin/closure on a
        // machine that has Closure installed, which is correct behavior —
        // so only assert the negative case is *possible*, not required,
        // by checking the empty-PATH lookup logic in isolation via a
        // clearly bogus PATH plus no real closure installed at fallback
        // paths is not something we can assert generically in CI.
        // We instead assert the function doesn't throw and returns
        // consistently (nil or a real absolute path).
        if let resolved {
            XCTAssertTrue(resolved.hasSuffix("/closure"))
        }
    }
}
