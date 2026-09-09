import SwiftUI
import AppKit

@main
struct ClosureMenuBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        MenuBarExtra("Closure Quick Search", systemImage: "text.magnifyingglass") {
            Button("Open Quick Search") { appDelegate.togglePalette() }
                .keyboardShortcut("k", modifiers: [.command, .shift])
            Divider()
            Text(appDelegate.cliStatusText)
                .foregroundStyle(.secondary)
            Divider()
            Button("Quit Closure Quick Search") { NSApplication.shared.terminate(nil) }
                .keyboardShortcut("q", modifiers: [.command])
        }
        .menuBarExtraStyle(.menu)
    }
}

/// Runs the app as a plain background accessory (no Dock icon, no app
/// switcher entry) and owns the long-lived search state, global hotkey
/// monitor, and palette panel.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let viewModel = SearchViewModel()
    private var panelController: PalettePanelController?
    private var hotKeyMonitor: HotKeyMonitor?

    var cliStatusText: String {
        viewModel.cliAvailable ? "closure CLI found" : "closure CLI not found — run closure/install.sh"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let controller = PalettePanelController(viewModel: viewModel)
        panelController = controller

        let monitor = HotKeyMonitor { [weak controller] in
            controller?.toggle()
        }
        monitor.start()
        hotKeyMonitor = monitor
    }

    @MainActor
    func togglePalette() {
        panelController?.toggle()
    }
}
