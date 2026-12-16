import AppKit
import SwiftUI

/// Hosts SettingsView in an AppKit window SuperPaste controls directly.
///
/// SwiftUI's Settings scene can only be opened from inside a live SwiftUI
/// view (SettingsLink or the openSettings environment action). The HUD and
/// the menu bar need to open it when no such view exists, e.g. with the main
/// window closed, so the window is managed here instead.
@MainActor
final class SettingsWindowController {
    static let shared = SettingsWindowController()

    private var window: NSWindow?

    func show(appState: AppState) {
        let window = self.window ?? makeWindow(appState: appState)
        self.window = window
        // A menu-bar click or a HUD button doesn't activate SuperPaste on its
        // own; without this the window opens behind the frontmost app.
        NSApp.activate(ignoringOtherApps: true)
        if !window.isVisible { window.center() }
        window.makeKeyAndOrderFront(nil)
    }

    private func makeWindow(appState: AppState) -> NSWindow {
        let controller = NSHostingController(rootView: SettingsView().environmentObject(appState))
        let window = NSWindow(contentViewController: controller)
        window.title = "SuperPaste Settings"
        window.styleMask = [.titled, .closable, .miniaturizable]
        window.isReleasedWhenClosed = false
        window.setFrameAutosaveName("SuperPasteSettings")
        return window
    }
}
