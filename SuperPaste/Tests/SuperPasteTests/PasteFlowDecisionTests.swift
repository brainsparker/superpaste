import AppKit
import Combine
import Foundation
import Testing
@testable import SuperPaste

/// Decision logic behind the user-facing fixes: Magic Copy arming, paste
/// destination identity, hosted error mapping, and direct-provider cleanup.
@MainActor
struct PasteFlowDecisionTests {
    private let link = "https://superpaste.ai/share#c=v1.abc"

    // MARK: Smart Share

    @Test func campaignLinkTriggersMagicCopyOncePerClipboardChange() {
        var trigger = SmartShareTrigger()
        #expect(trigger.decide(link: link, changeCount: 10, usesHostedBackend: true) == .magicCopy(link: link))
        trigger.consume(changeCount: 10)
        // Response written at 11, user's clipboard (the link) restored at 12.
        trigger.clipboardRestored(original: 10, restored: 12)
        #expect(trigger.decide(link: link, changeCount: 12, usesHostedBackend: true) == .normalPaste)
        // Restoring again later (e.g. after a normal paste) still doesn't re-arm.
        trigger.clipboardRestored(original: 12, restored: 14)
        #expect(trigger.decide(link: link, changeCount: 14, usesHostedBackend: true) == .normalPaste)
    }

    @Test func copyingTheLinkAgainRearmsMagicCopy() {
        var trigger = SmartShareTrigger()
        trigger.consume(changeCount: 10)
        trigger.clipboardRestored(original: 10, restored: 12)
        #expect(trigger.decide(link: link, changeCount: 20, usesHostedBackend: true) == .magicCopy(link: link))
    }

    @Test func unrelatedRestorationDoesNotMoveConsumption() {
        var trigger = SmartShareTrigger()
        trigger.consume(changeCount: 10)
        trigger.clipboardRestored(original: 30, restored: 32)
        #expect(trigger.consumedChangeCount == 10)
    }

    @Test func failedMagicCopyStaysRetryable() {
        // Nothing consumed: a network failure before pasting leaves the link armed.
        let trigger = SmartShareTrigger()
        #expect(trigger.decide(link: link, changeCount: 10, usesHostedBackend: true) == .magicCopy(link: link))
    }

    @Test func ownProvidersIgnoreTheLinkAndReplyNormally() {
        let trigger = SmartShareTrigger()
        #expect(trigger.decide(link: link, changeCount: 10, usesHostedBackend: false) == .normalPaste)
        #expect(trigger.decide(link: nil, changeCount: 10, usesHostedBackend: true) == .normalPaste)
    }

    // MARK: Destination identity

    private typealias Snapshot = PasteDestination.FocusSnapshot<String>

    private func same(_ original: Snapshot, _ current: Snapshot?) -> Bool {
        PasteDestination.isSameTarget(original: original, current: current, equal: ==)
    }

    @Test func sameFieldSurvivesTitleAndContentChanges() {
        // Titles and field contents aren't part of identity, so an unread
        // badge or live document edits can't discard a finished reply.
        let original = Snapshot(pid: 42, window: "window-1", field: "field-1", editable: true)
        #expect(same(original, Snapshot(pid: 42, window: "window-1", field: "field-1", editable: true)))
    }

    @Test func movedFocusIsRefused() {
        let original = Snapshot(pid: 42, window: "window-1", field: "field-1", editable: true)
        #expect(!same(original, Snapshot(pid: 42, window: "window-1", field: "field-2", editable: true)))
        #expect(!same(original, Snapshot(pid: 42, window: "window-2", field: "field-1", editable: true)))
        #expect(!same(original, Snapshot(pid: 43, window: "window-1", field: "field-1", editable: true)))
        #expect(!same(original, nil))
    }

    @Test func fieldThatStoppedBeingEditableIsRefused() {
        let original = Snapshot(pid: 42, window: "window-1", field: "field-1", editable: true)
        #expect(!same(original, Snapshot(pid: 42, window: "window-1", field: "field-1", editable: false)))
    }

    @Test func lookupFailuresHaveDistinctMessages() {
        let failures: [PasteDestination.LookupFailure] = [.noFocusedElement, .notEditable, .secureField, .windowNotMatched]
        #expect(Set(failures.map(\.message)).count == failures.count)
        #expect(PasteFailure.destination(.secureField).code == .protectedContext)
        #expect(PasteFailure.destination(.notEditable).code == .noDestination)
    }

    // MARK: Hosted errors

    private func hosted(_ status: Int, _ json: String) -> LLMService.LLMError {
        LLMService.hostedError(status: status, data: Data(json.utf8))
    }

    @Test func providerOverloadIsNotTheUsersLimit() {
        let error = hosted(503, #"{"error":"upstream_busy","message":"Provider overloaded"}"#)
        guard case .upstreamBusy = error else { Issue.record("got \(error)"); return }
        let failure = PasteFailure.provider(error)
        #expect(failure.code == .upstreamBusy)
        #expect(failure.recovery == .retry)
        #expect(failure.message.contains("not your limit"))
    }

    @Test func sharedTrialCapacityDiffersFromPersonalLimit() {
        guard case .serviceBusy = hosted(503, #"{"error":"service_busy"}"#) else { Issue.record("service_busy"); return }
        guard case .dailyLimitReached = hosted(429, #"{"error":"rate_limited"}"#) else { Issue.record("rate_limited"); return }
        #expect(PasteFailure.provider(.serviceBusy).headline != PasteFailure.provider(.dailyLimitReached).headline)
    }

    @Test func upstreamAndRoutingErrorsAreNamed() {
        guard case .upstreamError = hosted(502, #"{"error":"upstream_error"}"#) else { Issue.record("upstream_error"); return }
        guard case .serviceOutOfDate(404) = hosted(404, #"{"error":"not_found"}"#) else { Issue.record("not_found"); return }
        guard case .serviceOutOfDate(405) = hosted(405, #"{"error":"method_not_allowed"}"#) else { Issue.record("method_not_allowed"); return }
    }

    @Test func unknownCodesUseTheServerMessage() {
        let error = hosted(500, #"{"error":"brand_new_code","message":"Maintenance until 10:00 UTC."}"#)
        #expect(PasteFailure.provider(error).message == "Maintenance until 10:00 UTC.")
        guard case .serverError(500) = hosted(500, "not json") else { Issue.record("fallback"); return }
    }

    @Test func campaignAndAccountCodesStillMap() {
        guard case .campaignExpired = hosted(422, #"{"error":"campaign_expired"}"#) else { Issue.record("campaign"); return }
        guard case .trialExpired = hosted(402, #"{"error":"trial_expired"}"#) else { Issue.record("trial"); return }
        guard case .rateLimited = hosted(429, #"{}"#) else { Issue.record("429"); return }
    }

    @Test func errorHeadlinesMatchTheCause() {
        #expect(PasteFailure.provider(.networkError(URLError(.notConnectedToInternet))).headline == "Can't connect")
        #expect(PasteFailure.provider(.trialSignInRequired).headline == "Sign in needed")
        #expect(PasteFailure.destinationChanged.headline == "Reply not pasted")
    }

    // MARK: Direct-provider output

    @Test func cleanupStripsWrappingFence() {
        #expect(LLMService.cleanDirectOutput("```swift\nlet x = 1\nprint(x)\n```") == "let x = 1\nprint(x)")
        #expect(LLMService.cleanDirectOutput("```\nplain\n```") == "plain")
    }

    @Test func cleanupStripsWrappingQuotes() {
        #expect(LLMService.cleanDirectOutput("\"Sounds good, see you then!\"") == "Sounds good, see you then!")
        #expect(LLMService.cleanDirectOutput("\u{201C}Thanks!\u{201D}") == "Thanks!")
    }

    @Test func cleanupStripsPreambleLine() {
        #expect(LLMService.cleanDirectOutput("Here's a reply:\nTuesday at 10 works.") == "Tuesday at 10 works.")
        #expect(LLMService.cleanDirectOutput("Here is the code:\n```\nfoo()\n```") == "foo()")
    }

    @Test func cleanupLeavesLegitimateContentAlone() {
        let samples = [
            "\"Yes,\" she said, \"tomorrow.\"",
            "Use ```code``` blocks in Slack like this.",
            "Here's what I think: we should ship it.",
            "Here's the plan:",
            "Intro\n```\ncode\n```\nOutro",
            "```\none\n```\ntext\n```\ntwo\n```",
            "Hi Sam,\n\nTuesday works.\n\nBest,\nAlex",
        ]
        for sample in samples {
            #expect(LLMService.cleanDirectOutput(sample) == sample)
        }
    }

    @Test func directPromptCarriesDateAndFieldRules() {
        let date = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01T00:00:00Z
        let prompt = LLMService.buildTextPrompt(appName: "Mail", windowTitle: "Inbox", now: date)
        #expect(prompt.contains("Today's date: "))
        #expect(prompt.contains("2026") || prompt.contains("2025"))
        let system = APIConfig.buildSystemPrompt(personalContext: "")
        #expect(system.contains("[Your Name]"))
        #expect(system.contains("code fences"))
        #expect(system.contains("single focused field"))
    }

    // MARK: HUD placement

    @Test func hudFollowsTheDestinationScreen() {
        let primary = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let right = CGRect(x: 1440, y: -180, width: 1920, height: 1080)
        // A window on the right-hand display, in top-left-origin coordinates.
        let window = CGRect(x: 1600, y: 200, width: 800, height: 600)
        #expect(HUDPosition.screenIndex(containing: window, screenFrames: [primary, right]) == 1)
        #expect(HUDPosition.screenIndex(containing: CGRect(x: 100, y: 100, width: 400, height: 300), screenFrames: [primary, right]) == 0)
        #expect(HUDPosition.screenIndex(containing: nil, screenFrames: [primary, right]) == nil)
        #expect(HUDPosition.screenIndex(containing: CGRect(x: 9000, y: 9000, width: 10, height: 10), screenFrames: [primary, right]) == nil)
    }

    // MARK: Permission publishing

    @Test func unchangedPermissionDoesNotRepublish() {
        let manager = PermissionManager(screenProbe: { true })
        var changes = 0
        let subscription = manager.objectWillChange.sink { changes += 1 }
        for _ in 0..<5 { manager.checkPermission() }
        #expect(changes == 0)
        subscription.cancel()
    }
}
