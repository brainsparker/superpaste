import AppKit
import ApplicationServices

/// The focused, editable text field a reply will be pasted into.
///
/// Identity is the app, the focused window, and the focused AX element. The
/// field's contents and the window title are deliberately not part of it: a
/// chat app bumping its unread count or a live document changing underneath
/// the cursor must not discard a finished reply, but focus moving to another
/// element, window, or app must.
struct PasteDestination {
    let pid: pid_t
    let window: AXUIElement
    let field: AXUIElement
    let windowID: CGWindowID
    /// Window bounds in global display coordinates (origin top-left), used to
    /// place the HUD on the same screen as the destination.
    let windowFrame: CGRect
    let insertion: InsertionContext

    enum LookupFailure: Error, Equatable {
        case noFocusedElement
        case notEditable
        case secureField
        case windowNotMatched

        var message: String {
            let shortcut = HotkeyPreset.current.shortName
            switch self {
            case .noFocusedElement:
                return "Nothing is focused. Click into a text field, then press \(shortcut)."
            case .notEditable:
                return "The focused item isn't an editable text field. Click where you want to type, then press \(shortcut)."
            case .secureField:
                return "A password field is focused \u{2014} SuperPaste won't paste there."
            case .windowNotMatched:
                return "Couldn't identify the active window. Bring it to the front, then try again."
            }
        }
    }

    /// Element-agnostic identity so the matching rule can be tested without
    /// live accessibility elements.
    struct FocusSnapshot<Element> {
        let pid: pid_t
        let window: Element
        let field: Element
        let editable: Bool
    }

    static func isSameTarget<Element>(
        original: FocusSnapshot<Element>,
        current: FocusSnapshot<Element>?,
        equal: (Element, Element) -> Bool
    ) -> Bool {
        guard let current, current.editable else { return false }
        return original.pid == current.pid && equal(original.window, current.window) && equal(original.field, current.field)
    }

    @MainActor static func current() -> Self? {
        try? resolve().get()
    }

    @MainActor static func resolve() -> Result<Self, LookupFailure> {
        _ = configureMessagingTimeout
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return .failure(.noFocusedElement) }
        let app = applicationElement(pid)
        // Electron and Chromium build their accessibility tree only after
        // AXManualAccessibility is set, so the first lookup in a fresh app can
        // miss the field. One short retry covers that, once per process.
        let newlyEnabled = enableManualAccessibility(app, pid: pid)
        var result = lookup(app: app, pid: pid)
        if newlyEnabled, case .failure(let failure) = result, failure != .secureField {
            usleep(150_000)
            result = lookup(app: app, pid: pid)
        }
        return result
    }

    @MainActor func isStillFocused() -> Bool {
        guard let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return false }
        let app = Self.applicationElement(frontPID)
        let current = Self.element(app, attribute: kAXFocusedUIElementAttribute).flatMap { field in
            Self.focusedWindow(app, field: field).map { window in
                FocusSnapshot(pid: frontPID, window: window, field: field, editable: Self.editability(of: field) == nil)
            }
        }
        return Self.isSameTarget(
            original: FocusSnapshot(pid: pid, window: window, field: field, editable: true),
            current: current,
            equal: { CFEqual($0, $1) }
        )
    }

    // MARK: - Lookup

    private static func lookup(app: AXUIElement, pid: pid_t) -> Result<Self, LookupFailure> {
        guard let field = element(app, attribute: kAXFocusedUIElementAttribute) else { return .failure(.noFocusedElement) }
        if let failure = editability(of: field) { return .failure(failure) }
        guard let window = focusedWindow(app, field: field) else { return .failure(.windowNotMatched) }
        guard let range = selectedRange(field) else { return .failure(.notEditable) }
        let length = characterCount(field)
        if let length, range.location > length || range.length > length - range.location { return .failure(.notEditable) }
        guard let frame = frame(of: window),
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
              let windowID = matchingWindowID(frame: frame, title: value(window, attribute: kAXTitleAttribute) as? String, pid: pid, windows: windows)
        else { return .failure(.windowNotMatched) }
        return .success(Self(pid: pid, window: window, field: field, windowID: windowID, windowFrame: frame,
                             insertion: .init(characterCount: length, selectionLocation: range.location, selectionLength: range.length)))
    }

    private static func focusedWindow(_ app: AXUIElement, field: AXUIElement) -> AXUIElement? {
        element(app, attribute: kAXFocusedWindowAttribute) ?? element(field, attribute: kAXWindowAttribute)
    }

    private static let textRoles: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole]

    /// Nil when the element accepts typed text; otherwise why it doesn't.
    /// A non-text role counts only when its value is settable and it reports
    /// a text selection, which is how some web views expose editable regions.
    private static func editability(of field: AXUIElement) -> LookupFailure? {
        if value(field, attribute: kAXSubroleAttribute) as? String == kAXSecureTextFieldSubrole { return .secureField }
        if value(field, attribute: kAXEnabledAttribute) as? Bool == false { return .notEditable }
        guard selectedRange(field) != nil else { return .notEditable }
        let role = value(field, attribute: kAXRoleAttribute) as? String
        if let role, textRoles.contains(role) { return nil }
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else {
            return .notEditable
        }
        return nil
    }

    private static func selectedRange(_ field: AXUIElement) -> CFRange? {
        guard let rangeValue = value(field, attribute: kAXSelectedTextRangeAttribute),
              CFGetTypeID(rangeValue) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(unsafeBitCast(rangeValue, to: AXValue.self), .cfRange, &range),
              range.location >= 0, range.length >= 0 else { return nil }
        return range
    }

    /// Asks for the length instead of copying the field's full value, which
    /// can be megabytes in a long document and is not needed for identity.
    private static func characterCount(_ field: AXUIElement) -> Int? {
        value(field, attribute: kAXNumberOfCharactersAttribute) as? Int
    }

    private static func frame(of window: AXUIElement) -> CGRect? {
        guard let position = value(window, attribute: kAXPositionAttribute),
              let size = value(window, attribute: kAXSizeAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { return nil }
        return CGRect(origin: point, size: dimensions)
    }

    static func matchingWindowID(frame: CGRect, title: String?, pid: pid_t, windows: [[String: Any]]) -> CGWindowID? {
        let matches = windows.filter { entry in
            guard entry[kCGWindowOwnerPID as String] as? Int32 == pid,
                  entry[kCGWindowLayer as String] as? Int == 0,
                  let raw = entry[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: raw) else { return false }
            let sameBounds = abs(rect.minX - frame.minX) < 2 && abs(rect.minY - frame.minY) < 2
                && abs(rect.width - frame.width) < 2 && abs(rect.height - frame.height) < 2
            let cgTitle = entry[kCGWindowName as String] as? String
            return sameBounds && (title == nil || cgTitle == nil || title == cgTitle)
        }
        guard matches.count == 1 else { return nil }
        return matches[0][kCGWindowNumber as String] as? CGWindowID
    }

    // MARK: - AX plumbing

    /// AX calls run on the main thread and default to a 6 s timeout per
    /// message, so one hung target app could freeze SuperPaste. Bound every
    /// element's messaging globally; the app element gets a tighter limit.
    private static let configureMessagingTimeout: Void = {
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.0)
    }()

    private static func applicationElement(_ pid: pid_t) -> AXUIElement {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        return app
    }

    @MainActor private static var manualAccessibilityPIDs = Set<pid_t>()

    /// Returns true only the first time it is set for a process. Only
    /// AXManualAccessibility is used: AXEnhancedUserInterface also wakes
    /// Chromium's tree but breaks window animations and positioning in
    /// several apps.
    @MainActor private static func enableManualAccessibility(_ app: AXUIElement, pid: pid_t) -> Bool {
        guard pid != getpid(), manualAccessibilityPIDs.insert(pid).inserted else { return false }
        return AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
    }

    private static func value(_ element: AXUIElement, attribute: String) -> CFTypeRef? {
        var result: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &result) == .success else {
            return nil
        }
        return result
    }

    private static func element(_ source: AXUIElement, attribute: String) -> AXUIElement? {
        guard let result = value(source, attribute: attribute),
              CFGetTypeID(result) == AXUIElementGetTypeID() else { return nil }
        // AXUIElement has no conditional Swift cast; validate its CF type first.
        return unsafeBitCast(result, to: AXUIElement.self)
    }
}
