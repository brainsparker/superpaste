import Foundation

struct PasteFailure: Equatable {
    enum Code: String {
        case screenPermission, accessibilityPermission, capture, protectedContext
        case noDestination, destinationChanged, pasteUnavailable, clipboardChanged
        case network, rateLimited, dailyLimit, trialExpired, licenseInvalid, signIn
        case upstreamBusy, serviceBusy
        case providerConfiguration, providerResponse, timeout, unknown
    }

    let code: Code
    let message: String
    let recovery: HUDRecoveryAction?

    /// Short HUD title. Says what happened rather than always "Couldn't paste",
    /// which reads as a bug even when the cause is a busy provider or a
    /// missing text field.
    var headline: String {
        switch code {
        case .screenPermission, .accessibilityPermission: return "Permission needed"
        case .capture: return "Couldn't read this window"
        case .protectedContext: return "Not available here"
        case .noDestination: return "No text field selected"
        case .destinationChanged: return "Reply not pasted"
        case .pasteUnavailable: return "Couldn't paste"
        case .clipboardChanged: return "Clipboard changed"
        case .network: return "Can't connect"
        case .rateLimited: return "Too many requests"
        case .dailyLimit: return "Daily limit reached"
        case .trialExpired: return "Trial ended"
        case .licenseInvalid: return "License problem"
        case .signIn: return "Sign in needed"
        case .upstreamBusy: return "AI provider is busy"
        case .serviceBusy: return "Trial capacity reached"
        case .providerConfiguration: return "Check your settings"
        case .providerResponse: return "Something went wrong"
        case .timeout: return "Took too long"
        case .unknown: return "Couldn't paste"
        }
    }

    static func provider(_ error: LLMService.LLMError) -> Self {
        let code: Code
        let recovery: HUDRecoveryAction?
        switch error {
        case .networkError: (code, recovery) = (.network, .retry)
        case .rateLimited: (code, recovery) = (.rateLimited, .retry)
        case .dailyLimitReached: (code, recovery) = (.dailyLimit, nil)
        case .trialExpired: (code, recovery) = (.trialExpired, .openSettings)
        case .licenseInvalid: (code, recovery) = (.licenseInvalid, .openSettings)
        case .upstreamBusy: (code, recovery) = (.upstreamBusy, .retry)
        case .serviceBusy: (code, recovery) = (.serviceBusy, .openSettings)
        case .serverError, .serverMessage, .upstreamError, .invalidResponse, .emptyResponse, .truncatedResponse:
            (code, recovery) = (.providerResponse, .retry)
        case .serviceOutOfDate: (code, recovery) = (.providerResponse, nil)
        case .timeout: (code, recovery) = (.timeout, .retry)
        case .trialSignInRequired, .trialEmailUnverified:
            (code, recovery) = (.signIn, .openSettings)
        case .invalidAPIKey, .providerNotConfigured, .modelNotFound, .noModelsAvailable:
            (code, recovery) = (.providerConfiguration, .openSettings)
        case .localServerUnreachable:
            (code, recovery) = (.network, .retry)
        case .campaignBlocked:
            // Retrying regenerates the draft, which may pass the guardrail.
            (code, recovery) = (.providerResponse, .retry)
        case .campaignExpired, .campaignInvalid:
            (code, recovery) = (.providerResponse, nil)
        case .shareUnavailableInBYOKMode:
            (code, recovery) = (.providerConfiguration, .openSettings)
        case .imageEncodingFailed, .unclearContext:
            (code, recovery) = (.capture, nil)
        }
        return Self(code: code, message: error.userFriendlyMessage, recovery: recovery)
    }

    static func destination(_ failure: PasteDestination.LookupFailure) -> Self {
        switch failure {
        case .secureField: return Self(code: .protectedContext, message: failure.message, recovery: nil)
        case .noFocusedElement, .notEditable, .windowNotMatched:
            return Self(code: .noDestination, message: failure.message, recovery: nil)
        }
    }

    static let destinationChanged = Self(
        code: .destinationChanged,
        message: "Your reply is ready, but focus moved to a different field or window. Copy it when you're ready.",
        recovery: .copyResponse
    )
}
