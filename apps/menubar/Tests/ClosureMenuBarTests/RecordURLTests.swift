import XCTest
@testable import ClosureMenuBar

final class RecordURLTests: XCTestCase {
    func testDefaultStoreRootIsHomeDotClosureStore() {
        let root = ClosureStore.resolveRoot(environment: [:])
        XCTAssertEqual(root.path, "\(NSHomeDirectory())/.closure/store")
    }

    func testStoreRootHonorsClosureStoreEnvOverride() {
        let root = ClosureStore.resolveRoot(environment: ["CLOSURE_STORE": "/tmp/custom-closure-store"])
        XCTAssertEqual(root.path, "/tmp/custom-closure-store")
    }

    func testRecordURLBuildsTierAndHashPath() {
        let hit = SearchHit(
            id: "ae912649f9604b41",
            score: 2,
            tier: "inbox",
            kind: "source",
            title: "title",
            source: "text · via superwhisper · ~/Documents/...",
            why: nil,
            snippet: "snippet"
        )
        let root = URL(fileURLWithPath: "/tmp/closure-store", isDirectory: true)
        let url = hit.recordURL(storeRoot: root)
        XCTAssertEqual(url.path, "/tmp/closure-store/inbox/ae912649f9604b41.md")
    }

    func testRecordURLUsesDefaultStoreRootWhenNotProvided() {
        let hit = SearchHit(
            id: "abc", score: 1, tier: "canon", kind: "note",
            title: "t", source: "s", why: nil, snippet: "sn"
        )
        let url = hit.recordURL()
        XCTAssertEqual(url.path, "\(NSHomeDirectory())/.closure/store/canon/abc.md")
    }
}
