import XCTest
@testable import Optio

final class MotePostTests: XCTestCase {
    @MainActor
    func testTabAndLink() {
        let router = AppRouter()
        XCTAssertTrue(router.handle(url: URL(string: "optio://section/motepost")!))
        XCTAssertEqual(router.selectedTab, .work)
        XCTAssertEqual(router.pendingSection, .motePost)
    }

    func testSessionGrantsAreExplicitAndClearedOnIncompatibleWork() {
        var draft = WorkForm.Draft.empty
        draft.then = .waitsForMe
        draft.runtime = "codex"
        draft.withRepo = false
        func settings(_ draft: WorkForm.Draft) -> AnyCodable? {
            WorkForm.specFor(draft, repoUrl: "", name: "Review")["settings"]
        }
        XCTAssertTrue(WorkForm.offersMotePost(draft))
        XCTAssertNil(settings(draft))
        draft.motePost = ["b": .post, "a": .read]
        XCTAssertEqual(settings(draft), .object(["motePost": .array([
            .object(["id": "a", "access": "read"]),
            .object(["id": "b", "access": "post"]),
        ])]))
        var unsupported = draft
        unsupported.runtime = "openclaw"
        XCTAssertNil(settings(unsupported))
        unsupported.runtime = WorkForm.terminal
        XCTAssertNil(settings(unsupported))
        unsupported = draft
        unsupported.location.runTarget = .local
        XCTAssertTrue(WorkForm.normalize(unsupported).motePost.isEmpty)
        draft.then = .exits
        XCTAssertTrue(WorkForm.normalize(draft).motePost.isEmpty)
        XCTAssertNil(settings(draft))
    }

    func testFeedDecodesReplyAndStructuredContent() throws {
        let raw = #"{"posts":[{"id":"id","from":"address","created":100,"body":{"reply_to":"parent","parts":[{"type":"text/plain","bytes":"QQ"}],"data":{"ok":true}}}],"next":"next"}"#
        let feed = try APIClient().decoder.decode(MotePostFeed.self, from: Data(raw.utf8))
        XCTAssertEqual(feed.posts.first?.body.replyTo, "parent")
        XCTAssertEqual(feed.posts.first?.body.data, .object(["ok": true]))
        XCTAssertEqual(feed.posts.first?.body.parts?.count, 1)
        XCTAssertEqual(feed.next, "next")
        XCTAssertNil(feed.replies)
    }

    @MainActor
    func testPostApprovalOnlyUsesLiveOwnerFrames() {
        let model = SessionChatModel(sessionId: "session", api: APIClient())
        var proposal: [String: Any] = [
            "type": "action_proposal", "actionId": "pending",
            "motePost": ["board": "lab", "channel": "results", "group": "group", "agent": "sender", "text": "Review me"]
        ]
        model.handle(.json(proposal))
        XCTAssertTrue(model.pendingPosts.isEmpty)
        proposal["ownerOnly"] = true
        model.handle(.json(proposal))
        model.handle(.json(proposal))
        XCTAssertEqual(model.pendingPosts.map(\.text), ["Review me"])
        model.handle(.json(["type": "action_expired", "actionId": "pending"]))
        XCTAssertTrue(model.pendingPosts.isEmpty)
        model.handle(.json(proposal))
        model.handle(.opened)
        XCTAssertTrue(model.pendingPosts.isEmpty)
    }
}
