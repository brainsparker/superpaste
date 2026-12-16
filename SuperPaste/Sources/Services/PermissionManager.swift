import AppKit
import CoreGraphics
import Combine

/// Manages Screen Recording and Accessibility permission checking and status.
/// Both permissions are REQUIRED for SuperPaste to function.
@MainActor
final class PermissionManager: ObservableObject {
    static let shared = PermissionManager()

    // MARK: - Published State

    @Published private(set) var screenRecordingEnabled: Bool = false
    @Published private(set) var accessibilityEnabled: Bool = false

    /// True when the user has attempted to grant Screen Recording this session
    /// but the app hasn't detected it yet — hints that a relaunch may be needed.
    @Published private(set) var mayNeedRelaunch: Bool = false

    // MARK: - Private

    private var pollingTimer: Timer?
    private var currentPollingInterval: TimeInterval?
    /// Fast while the user is granting permissions in System Settings.
    private let setupPollingInterval: TimeInterval = 1.0
    /// Once both are granted, only a slow check for revocation remains;
    /// app activation and wake also re-check through AppState.
    private let grantedPollingInterval: TimeInterval = 30.0
    private let screenProbe: (() -> Bool)?

    // MARK: - Initialization

    init(screenProbe: (() -> Bool)? = nil) {
        self.screenProbe = screenProbe
        checkPermission()
        checkAccessibilityPermission()
    }

    // MARK: - Public API

    /// Check the current Screen Recording permission status.
    /// Updates the `screenRecordingEnabled` property.
    ///
    /// `CGPreflightScreenCaptureAccess()` is unreliable for ad-hoc signed builds — the TCC
    /// database ties permissions to a code-signing identity that changes on every rebuild.
    /// Fall back to probing actual capability: window names are only readable when Screen
    /// Recording is granted, so if we can see at least one, we have permission.
    @discardableResult
    func checkPermission() -> Bool {
        if let screenProbe {
            return recordScreenRecording(screenProbe())
        }
        if CGPreflightScreenCaptureAccess() {
            return recordScreenRecording(true)
        }

        // Capability probe: kCGWindowName for other apps is only populated when Screen Recording is allowed.
        let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] ?? []
        let currentPID = getpid()
        let hasAccess = windowList.contains { window in
            guard let ownerPID = window[kCGWindowOwnerPID as String] as? Int32,
                  ownerPID != currentPID,
                  let layer = window[kCGWindowLayer as String] as? Int,
                  layer == 0,
                  let windowName = window[kCGWindowName as String] as? String
            else {
                return false
            }

            return !windowName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }

        return recordScreenRecording(hasAccess)
    }

    /// Publishes only real changes; every assignment to a @Published value
    /// fires objectWillChange and re-renders every observing view.
    private func recordScreenRecording(_ enabled: Bool) -> Bool {
        if screenRecordingEnabled != enabled { screenRecordingEnabled = enabled }
        if enabled && mayNeedRelaunch { mayNeedRelaunch = false }
        return enabled
    }

    /// Check the current Accessibility permission status.
    /// Updates the `accessibilityEnabled` property.
    @discardableResult
    func checkAccessibilityPermission() -> Bool {
        let enabled = AXIsProcessTrusted()
        if accessibilityEnabled != enabled { accessibilityEnabled = enabled }
        return enabled
    }

    /// Start polling for permission changes.
    /// Useful when the user is expected to enable permission in System Settings.
    func startPolling() {
        pollingTick()
    }

    /// Stop polling for permission changes.
    func stopPolling() {
        pollingTimer?.invalidate()
        pollingTimer = nil
        currentPollingInterval = nil
    }

    var pollingInterval: TimeInterval? { currentPollingInterval }

    private func pollingTick() {
        checkPermission()
        checkAccessibilityPermission()
        schedulePolling()
    }

    /// Re-picks the polling rate after an out-of-band check (app activation,
    /// wake) noticed a change. Does nothing unless polling was started.
    func adjustPollingInterval() {
        guard currentPollingInterval != nil else { return }
        schedulePolling()
    }

    private func schedulePolling() {
        let granted = screenRecordingEnabled && accessibilityEnabled
        let interval = granted ? grantedPollingInterval : setupPollingInterval
        guard interval != currentPollingInterval else { return }
        pollingTimer?.invalidate()
        currentPollingInterval = interval
        pollingTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.pollingTick() }
        }
    }

    /// Request Screen Recording permission and open System Settings.
    /// Calls CGRequestScreenCaptureAccess() first — this shows the system
    /// dialog on macOS 14+ where the user clicks "Open System Settings",
    /// which is less jarring than dropping them straight into the preference
    /// pane without context. If that call shows the dialog, we still open
    /// the pane as a reliable fallback.
    func openScreenRecordingSettings() {
        CGRequestScreenCaptureAccess()
        mayNeedRelaunch = true
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") else {
            return
        }
        NSWorkspace.shared.open(url)
    }

    /// Request Accessibility permission (shows system dialog) and open System Settings.
    func openAccessibilitySettings() {
        let options: NSDictionary = [kAXTrustedCheckOptionPrompt.takeRetainedValue() as String: true]
        AXIsProcessTrustedWithOptions(options)
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") else {
            return
        }
        NSWorkspace.shared.open(url)
    }

    deinit {
        pollingTimer?.invalidate()
    }
}