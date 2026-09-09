import AppKit

/// Watches for the global "open quick search" shortcut and any local
/// navigation keys the palette needs while it's key window.
///
/// Default shortcut is ⌘⇧K (not ⌘⇧Space, which collides with Spotlight).
/// Rebinding is left as a follow-up; see README.
final class HotKeyMonitor {
    /// kVK_ANSI_K
    static let defaultKeyCode: UInt16 = 0x28
    static let defaultModifiers: NSEvent.ModifierFlags = [.command, .shift]

    private var globalMonitor: Any?
    private var localMonitor: Any?
    let onToggle: () -> Void

    init(onToggle: @escaping () -> Void) {
        self.onToggle = onToggle
    }

    func start() {
        stop()
        globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handle(event)
        }
        // Global monitors don't fire for events delivered to our own app, so
        // also watch locally — this covers pressing the shortcut again while
        // the palette itself is key, to close it.
        localMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.matches(event) else { return event }
            self.onToggle()
            return nil
        }
    }

    func stop() {
        if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
        if let localMonitor { NSEvent.removeMonitor(localMonitor) }
        globalMonitor = nil
        localMonitor = nil
    }

    private func handle(_ event: NSEvent) {
        guard matches(event) else { return }
        onToggle()
    }

    private func matches(_ event: NSEvent) -> Bool {
        event.keyCode == Self.defaultKeyCode
            && event.modifierFlags.intersection(.deviceIndependentFlagsMask) == Self.defaultModifiers
    }

    deinit { stop() }
}
