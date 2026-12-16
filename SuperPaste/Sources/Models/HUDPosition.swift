import SwiftUI

/// Position of the HUD on screen
enum HUDPosition: String, CaseIterable, Identifiable {
    case topRight = "topRight"
    case topLeft = "topLeft"
    case bottomRight = "bottomRight"
    case bottomLeft = "bottomLeft"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .topRight: return "Top Right"
        case .topLeft: return "Top Left"
        case .bottomRight: return "Bottom Right"
        case .bottomLeft: return "Bottom Left"
        }
    }

    var icon: String {
        switch self {
        case .topRight: return "arrow.up.right"
        case .topLeft: return "arrow.up.left"
        case .bottomRight: return "arrow.down.right"
        case .bottomLeft: return "arrow.down.left"
        }
    }

    /// Index of the screen showing most of `windowFrame`.
    /// - Parameters:
    ///   - windowFrame: global display coordinates, origin at the top-left of
    ///     the primary screen (as reported by Accessibility and CGWindowList).
    ///   - screenFrames: AppKit screen frames, origin at the bottom-left of the
    ///     primary screen, which is `screenFrames[0]`.
    static func screenIndex(containing windowFrame: CGRect?, screenFrames: [CGRect]) -> Int? {
        guard let windowFrame, let primary = screenFrames.first else { return nil }
        let flipped = CGRect(x: windowFrame.minX, y: primary.maxY - windowFrame.maxY,
                             width: windowFrame.width, height: windowFrame.height)
        var best: (index: Int, area: CGFloat)?
        for (index, screen) in screenFrames.enumerated() {
            let overlap = screen.intersection(flipped)
            guard !overlap.isNull else { continue }
            let area = overlap.width * overlap.height
            if area > 0, area > (best?.area ?? 0) { best = (index, area) }
        }
        return best?.index
    }

    /// Calculate the origin point for the HUD window
    func origin(hudSize: CGSize, screenFrame: CGRect, margin: CGFloat = 16) -> CGPoint {
        switch self {
        case .topRight:
            return CGPoint(
                x: screenFrame.maxX - hudSize.width - margin,
                y: screenFrame.maxY - hudSize.height - margin
            )
        case .topLeft:
            return CGPoint(
                x: screenFrame.minX + margin,
                y: screenFrame.maxY - hudSize.height - margin
            )
        case .bottomRight:
            return CGPoint(
                x: screenFrame.maxX - hudSize.width - margin,
                y: screenFrame.minY + margin
            )
        case .bottomLeft:
            return CGPoint(
                x: screenFrame.minX + margin,
                y: screenFrame.minY + margin
            )
        }
    }
}
