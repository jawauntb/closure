import SwiftUI

struct SearchPaletteView: View {
    @ObservedObject var viewModel: SearchViewModel
    var onSubmit: (SearchHit) -> Void
    var onClose: () -> Void

    @FocusState private var fieldFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "text.magnifyingglass")
                    .foregroundStyle(.secondary)
                TextField("Search Closure…", text: $viewModel.query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 20, weight: .regular))
                    .focused($fieldFocused)
                    .onSubmit {
                        if let hit = viewModel.selectedHit { onSubmit(hit) }
                    }
                if viewModel.isSearching {
                    ProgressView().controlSize(.small)
                }
            }
            .padding(14)

            Divider()

            content
        }
        .frame(width: 640)
        .background(.regularMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onAppear { fieldFocused = true }
    }

    @ViewBuilder
    private var content: some View {
        if !viewModel.cliAvailable {
            statusRow(
                systemImage: "exclamationmark.triangle",
                text: "closure CLI not found — run closure/install.sh"
            )
        } else if viewModel.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            statusRow(systemImage: "text.magnifyingglass", text: "Type to search your Closure store")
        } else if viewModel.hits.isEmpty {
            statusRow(systemImage: "questionmark.circle", text: "No matches")
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(viewModel.hits.enumerated()), id: \.element.id) { index, hit in
                            SearchHitRow(
                                hit: hit,
                                query: viewModel.query,
                                isSelected: index == viewModel.selectedIndex
                            )
                            .id(index)
                            .contentShape(Rectangle())
                            .onTapGesture {
                                viewModel.selectedIndex = index
                                onSubmit(hit)
                            }
                        }
                    }
                    .padding(6)
                }
                .frame(maxHeight: 360)
                .onChange(of: viewModel.selectedIndex) { newValue in
                    proxy.scrollTo(newValue, anchor: .center)
                }
            }
        }
    }

    private func statusRow(systemImage: String, text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: systemImage).foregroundStyle(.secondary)
            Text(text).foregroundStyle(.secondary)
            Spacer()
        }
        .padding(16)
    }
}

private struct SearchHitRow: View {
    let hit: SearchHit
    let query: String
    let isSelected: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(hit.displayTitle)
                    .font(.system(size: 14, weight: .medium))
                    .lineLimit(1)
                Spacer()
                Text(hit.sourceBadge)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.15), in: Capsule())
            }
            Text(highlighted(hit.snippet, matching: query))
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(isSelected ? Color.accentColor.opacity(0.18) : Color.clear)
        )
    }

    /// Highlights every case-insensitive occurrence of a query word in the
    /// snippet. The CLI doesn't hand back match offsets, so this is a
    /// best-effort client-side approximation of "the matched span".
    private func highlighted(_ snippet: String, matching query: String) -> AttributedString {
        var attributed = AttributedString(snippet)
        let words = query
            .split(whereSeparator: { $0.isWhitespace })
            .map(String.init)
            .filter { $0.count >= 2 }
        guard !words.isEmpty else { return attributed }

        for word in words {
            var searchRange = attributed.startIndex..<attributed.endIndex
            while let range = attributed[searchRange].range(of: word, options: .caseInsensitive) {
                attributed[range].foregroundColor = .primary
                attributed[range].font = .system(size: 12, weight: .bold)
                if range.upperBound < attributed.endIndex {
                    searchRange = range.upperBound..<attributed.endIndex
                } else {
                    break
                }
            }
        }
        return attributed
    }
}
