import XCTest
@testable import Optio

/// Clear immediately but retain a recoverable copy until delivery succeeds.
@MainActor
final class ChatComposerTests: XCTestCase {
    func testSuccessfulSendClearsTheText() async {
        let draft = ComposerDraft()
        draft.text = "  Fix the login bug\n"
        var delivered: [String] = []
        let sent = await draft.send { delivered.append($0); return true }
        XCTAssertTrue(sent)
        XCTAssertEqual(delivered, ["Fix the login bug"])
        XCTAssertEqual(draft.text, "")
        XCTAssertFalse(draft.sending)
    }

    func testFailedSendKeepsTheText() async {
        let draft = ComposerDraft()
        draft.text = "Fix the login bug"
        let sent = await draft.send { _ in false }
        XCTAssertFalse(sent)
        XCTAssertEqual(draft.text, "Fix the login bug")
        XCTAssertFalse(draft.sending)
        XCTAssertTrue(draft.canSend(), "The kept message can be sent again")
    }

    func testFieldIsEmptyWhileTheSendIsInFlight() async {
        let draft = ComposerDraft()
        draft.text = "Fix the login bug"
        var during: String?
        await draft.send { _ in during = draft.text; return true }
        XCTAssertEqual(during, "")
    }

    func testTextTypedDuringTheSendSurvivesEitherOutcome() async {
        let ok = ComposerDraft()
        ok.text = "First"
        await ok.send { _ in ok.text = "Second"; return true }
        XCTAssertEqual(ok.text, "Second")

        let failed = ComposerDraft()
        failed.text = "First"
        await failed.send { _ in failed.text = "Second"; return false }
        XCTAssertEqual(failed.text, "First\nSecond")
    }

    func testNewDraftWithTheSamePrefixIsKeptIntact() async {
        let draft = ComposerDraft()
        draft.text = "Fix"
        await draft.send { _ in draft.text = "Fix that too"; return true }
        XCTAssertEqual(draft.text, "Fix that too")
    }

    func testFailureRestoresUntrimmedTextWithoutAnExtraLineBreak() async {
        let draft = ComposerDraft()
        draft.text = "  First\n"
        await draft.send { _ in draft.text = "Second"; return false }
        XCTAssertEqual(draft.text, "  First\nSecond")
    }

    func testEditsToTheSentWordsAreNeverRemoved() async {
        let draft = ComposerDraft()
        draft.text = "Fix the login bug"
        await draft.send { _ in draft.text = "Fix the signup bug"; return true }
        XCTAssertEqual(draft.text, "Fix the signup bug")
    }

    func testDoubleTapSendsOnce() async {
        let draft = ComposerDraft()
        draft.text = "Once"
        let started = expectation(description: "send started")
        var continuation: CheckedContinuation<Bool, Never>?
        var calls = 0
        let first = Task {
            await draft.send { _ in
                calls += 1
                return await withCheckedContinuation { continuation = $0; started.fulfill() }
            }
        }
        await fulfillment(of: [started], timeout: 2)
        XCTAssertTrue(draft.sending)
        XCTAssertFalse(draft.canSend())
        let second = await draft.send { _ in calls += 1; return true }
        XCTAssertFalse(second)
        continuation?.resume(returning: true)
        _ = await first.value
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(draft.text, "")
    }

    func testDisabledOrBlankComposerSendsNothing() async {
        let draft = ComposerDraft()
        draft.text = "   \n"
        var calls = 0
        await draft.send { _ in calls += 1; return true }
        draft.text = "Hello"
        await draft.send(disabled: true) { _ in calls += 1; return true }
        XCTAssertEqual(calls, 0)
        XCTAssertEqual(draft.text, "Hello")
    }

    /// A composer rebuilt mid-send sees the same spinner and next draft.
    func testKeyedDraftOutlivesTheComposer() async {
        let key = "test:\(UUID().uuidString)"
        let draft = ChatDrafts.shared.draft(for: key)
        draft.text = "Hello"
        XCTAssertTrue(ChatDrafts.shared.draft(for: key) === draft)
        await draft.send { _ in
            let rebuilt = ChatDrafts.shared.draft(for: key)
            XCTAssertTrue(rebuilt.sending)
            XCTAssertEqual(rebuilt.text, "")
            rebuilt.text = "Next"
            return true
        }
        XCTAssertEqual(ChatDrafts.shared.draft(for: key).text, "Next")
    }

    // MARK: Each chat reports whether its send succeeded

    /// A server that answers every request with a 503.
    private var offline: APIClient { Self.client(status: 503) }

    private static func client(status: Int) -> APIClient {
        ComposerAPIProtocol.status = status
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ComposerAPIProtocol.self]
        let api = APIClient(session: URLSession(configuration: configuration))
        api.configure(baseURL: URL(string: "https://fixture.invalid"), token: "fixture-token", workspaceId: "workspace-a")
        return api
    }

    func testAgentChatKeepsTheMessageWhenThePostFails() async {
        let model = AgentDetailModel(agentId: "agent", api: offline)
        let draft = ComposerDraft()
        draft.text = "Ship it"
        let sent = await draft.send { await model.send($0) }
        XCTAssertFalse(sent)
        XCTAssertNotNil(model.actionError)
        XCTAssertEqual(draft.text, "Ship it")
    }

    func testReviewChatKeepsTheMessageWhenThePostFails() async {
        let model = ReviewDetailModel()
        let draft = ComposerDraft()
        draft.text = "Why this verdict?"
        let sent = await draft.send { await model.sendChat("review", text: $0, api: self.offline) }
        XCTAssertFalse(sent)
        XCTAssertNotNil(model.actionError)
        XCTAssertEqual(model.userMessages.last?.status, "failed")
        XCTAssertEqual(draft.text, "Why this verdict?")
    }

    func testTaskChatAndCommentsKeepTheMessageWhenThePostFails() async {
        let model = TaskDetailModel(id: "task")
        let api = offline
        let draft = ComposerDraft()
        draft.text = "Please add tests"
        let sent = await draft.send { text in await model.run(api: api) { try await api.sendTaskMessage("task", content: text, mode: "soft") } }
        XCTAssertFalse(sent)
        XCTAssertNotNil(model.actionError)
        XCTAssertFalse(model.busy)
        XCTAssertEqual(draft.text, "Please add tests")
    }

    func testTaskRunReportsSuccess() async {
        let model = TaskDetailModel(id: "task")
        let ok = await model.run(api: Self.client(status: 200)) {}
        XCTAssertTrue(ok)
        XCTAssertNil(model.actionError)
    }

    func testLocalChatReportsTheTransportResult() async {
        let model = LocalTranscriptModel(api: offline, terminalId: "t")
        let failed = ComposerDraft()
        failed.text = "Run the tests"
        let notSent = await failed.send { await model.send($0) { _ in throw URLError(.networkConnectionLost) } }
        XCTAssertFalse(notSent)
        XCTAssertEqual(failed.text, "Run the tests")
        XCTAssertEqual(model.outbox.messages.first?.delivery, .uncertain)

        let ok = ComposerDraft()
        ok.text = "Run the tests"
        let sent = await ok.send { await model.send($0) { _ in } }
        XCTAssertTrue(sent)
        XCTAssertEqual(ok.text, "")
    }

    /// A disconnected socket writes nothing, and says so.
    func testSocketWithoutAConnectionReportsTheWriteFailed() async {
        let socket = WebSocketClient(url: URL(string: "ws://fixture.invalid")!, tokenProvider: { nil }, autoReconnect: false)
        do {
            try await socket.send(json: ["type": "message", "content": "Hello"])
            XCTFail("A frame with no socket was reported as written")
        } catch {}
    }

    /// No socket (closed, or never opened): nothing was written.
    func testSessionChatWithoutASocketReportsFailure() async {
        let model = SessionChatModel(sessionId: "session", api: offline)
        model.handle(.json(["type": "status", "status": "ready"]))
        let draft = ComposerDraft()
        draft.text = "Hello"
        let sent = await draft.send { await model.send($0) }
        XCTAssertFalse(sent)
        XCTAssertEqual(draft.text, "Hello")
    }
}

private final class ComposerAPIProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var status = 503
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let status = Self.status
        let body: [String: Any] = status >= 400 ? ["error": "Temporarily unavailable"] : [:]
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
