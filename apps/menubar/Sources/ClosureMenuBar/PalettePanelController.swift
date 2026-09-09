import AppKit
import SwiftUI

/// Owns the floating, centered, Spotlight/Raycast-style search panel and
/// wires keyboard navigation (arrows, return, escape) plus blur-to-close.
@MainActor
final class PalettePanelController: NSObject, NSWindowDelegate {
    private let panel: NSPanel
    private let viewModel: SearchViewModel
    private var keyMonitor: Any?

    init(viewModel: SearchViewModel) {
        self.viewModel = viewModel
        panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 120),
            styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel, .closable],
            backing: .buffered,
            defer: false
        )
        super.init()

        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.level = .floating
        panel.hasShadow = true
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.delegate = self

        let hosting = NSHostingView(
            rootView: SearchPaletteView(
                viewModel: viewModel,
                onSubmit: { [weak self] hit in self?.open(hit) },
                onClose: { [weak self] in self?.hide() }
            )
        )
        panel.contentView = hosting
    }

    var isVisible: Bool { panel.isVisible }

    func toggle() {
        if panel.isVisible {
            hide()
        } else {
            show()
        }
    }

    func show() {
        panel.center()
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        viewModel.refreshOnReopen()
        installKeyMonitor()
    }

    func hide() {
        removeKeyMonitor()
        panel.orderOut(nil)
    }

    // MARK: NSWindowDelegate — blur closes the palette.

    func windowDidResignKey(_ notification: Notification) {
        hide()
    }

    // MARK: Keyboard navigation

    private func installKeyMonitor() {
        removeKeyMonitor()
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.panel.isKeyWindow else { return event }
            switch event.keyCode {
            case 53: // Escape
                self.hide()
                return nil
            case 125: // Down arrow
                self.viewModel.moveSelection(by: 1)
                return nil
            case 126: // Up arrow
                self.viewModel.moveSelection(by: -1)
                return nil
            default:
                return event
            }
        }
    }

    private func removeKeyMonitor() {
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
        keyMonitor = nil
    }

    // MARK: Opening a record

    /// QuickLook's markdown rendering is reached through the default handler
    /// for the file, which is what `NSWorkspace.shared.open(_:)` invokes —
    /// fast and non-disruptive since it doesn't require switching the
    /// frontmost app the way launching a full editor would.
    private func open(_ hit: SearchHit) {
        let url = hit.recordURL()
        NSWorkspace.shared.open(url)
        hide()
    }

    deinit {
        // NSEvent monitors and NSPanel teardown must happen on the main
        // actor; this controller is only ever deallocated together with the
        // app itself, so there is nothing to clean up here beyond ARC.
    }
}
