import SwiftUI
import Darwin

/// Startup that must not wait for a window: the HUD and permission polling
/// have to work for a menu-bar-only session where the main window never opens.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var hudManager: HUDManager?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // First: a run from the DMG or Downloads quits and reopens from
        // /Applications, so don't start services in the copy that's leaving.
        ApplicationsFolderMover.offerMoveIfNeeded()

        let appState = AppState.shared
        if hudManager == nil {
            hudManager = HUDManager(hudState: appState.hudState)
            hudManager?.setupKeyboardMonitoring()
        }
        appState.setup()
    }
}

/// SuperPaste main application entry point
@main
struct SuperPasteApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var appState = AppState.shared
    @StateObject private var updateController = UpdateController.shared

    init() {
        if CommandLine.arguments.contains("--permissions-status") {
            exit(PermissionStatusReporter.printStatus())
        }
    }

    var body: some Scene {
        // Main window
        WindowGroup {
            MainWindowView()
                .environmentObject(appState)
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
        .defaultSize(width: 400, height: 350)
        .commands {
            // Remove unwanted menu items
            CommandGroup(replacing: .newItem) {}
            // Settings lives in an AppKit window (see SettingsWindowController),
            // so the standard ⌘, item routes there.
            CommandGroup(replacing: .appSettings) {
                Button("Settings…") { appState.openSettings() }
                    .keyboardShortcut(",", modifiers: .command)
            }
        }

        // Menu bar presence — the only ambient signal that the hotkey is
        // armed, plus pause / recovery / updates without the main window.
        MenuBarExtra {
            MenuBarView()
                .environmentObject(appState)
        } label: {
            ZStack(alignment: .topTrailing) {
                Image(systemName: menuBarSymbol)

                if updateController.availableUpdate != nil {
                    Circle()
                        .fill(.red)
                        .frame(width: 6, height: 6)
                        .overlay(
                            Circle()
                                .stroke(Color(nsColor: .windowBackgroundColor), lineWidth: 1)
                        )
                        .offset(x: 4, y: -3)
                        .accessibilityHidden(true)
                }
            }
            .accessibilityLabel(
                updateController.availableUpdate == nil
                    ? "SuperPaste"
                    : "SuperPaste, update available"
            )
        }
    }

    private var menuBarSymbol: String {
        if appState.isPaused { return "pause.circle" }
        if appState.isProcessing { return "ellipsis.circle" }
        return "option"
    }
}
