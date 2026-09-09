import Foundation
import Combine

@MainActor
final class SearchViewModel: ObservableObject {
    static let debounceNanoseconds: UInt64 = 120_000_000 // 120ms

    @Published var query: String {
        didSet {
            guard oldValue != query else { return }
            UserDefaults.standard.set(query, forKey: Self.lastQueryDefaultsKey)
            scheduleSearch()
        }
    }
    @Published private(set) var hits: [SearchHit] = []
    @Published var selectedIndex: Int = 0
    @Published private(set) var isSearching: Bool = false

    let cli: ClosureCLI
    private static let lastQueryDefaultsKey = "ClosureMenuBar.lastQuery"
    private var searchTask: Task<Void, Never>?

    var cliAvailable: Bool { cli.isAvailable }

    init(cli: ClosureCLI = ClosureCLI()) {
        self.cli = cli
        self.query = UserDefaults.standard.string(forKey: Self.lastQueryDefaultsKey) ?? ""
    }

    /// Called when the palette reopens, so a restored non-empty query
    /// immediately re-runs (the debounce timer alone wouldn't fire since
    /// `query` didn't just change).
    func refreshOnReopen() {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, hits.isEmpty else { return }
        scheduleSearch()
    }

    func scheduleSearch() {
        searchTask?.cancel()
        let currentQuery = query
        searchTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.debounceNanoseconds)
            guard !Task.isCancelled else { return }
            await self?.runSearch(currentQuery)
        }
    }

    func runSearch(_ rawQuery: String) async {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cliAvailable else { return }
        guard !trimmed.isEmpty else {
            hits = []
            selectedIndex = 0
            return
        }
        isSearching = true
        defer { isSearching = false }
        do {
            let results = try await cli.search(query: trimmed, limit: 25)
            guard !Task.isCancelled else { return }
            hits = results
            selectedIndex = 0
        } catch {
            guard !Task.isCancelled else { return }
            hits = []
            selectedIndex = 0
        }
    }

    func moveSelection(by delta: Int) {
        guard !hits.isEmpty else { return }
        let count = hits.count
        selectedIndex = ((selectedIndex + delta) % count + count) % count
    }

    var selectedHit: SearchHit? {
        guard hits.indices.contains(selectedIndex) else { return nil }
        return hits[selectedIndex]
    }
}
