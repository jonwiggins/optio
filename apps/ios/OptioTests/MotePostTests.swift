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

    func testAgentSuggestionsMatchChannelAndPreserveDraftText() throws {
        let source = """
        {
          "channels":[{"id":"dev","group":"group","board":"lab","channel":"dev","canPost":true}],
          "reader":{"address":"personal","groups":["group"]},
          "sessions":[], "rosters":[],
          "agents":[
            {"id":"first","name":"Scout","handle":"scout-1","address":"one","channelIds":["dev"]},
            {"id":"second","name":"Atlas","handle":"atlas","address":"two","channelIds":["ops"]}
          ]
        }
        """
        let directory = try JSONDecoder().decode(MotePostDirectory.self, from: Data(source.utf8))
        let channel = try XCTUnwrap(directory.channels.first)
        let agents = directory.agents(in: channel)
        let mentions = BoardMentions(directory: directory, channel: channel)
        XCTAssertEqual(agents.map(\.mention), ["@scout-1"])
        XCTAssertEqual(directory.name(for: "personal"), "You")
        XCTAssertEqual(directory.name(for: "one"), "@scout-1")
        XCTAssertEqual(BoardMentions.fragment(in: "Can you help @"), "")
        XCTAssertEqual(BoardMentions.fragment(in: "Detail\n@scout-"), "scout-")
        XCTAssertNil(BoardMentions.fragment(in: "person@company"))
        XCTAssertNil(BoardMentions.fragment(in: "Sent @scout-1."))
        let agent = try XCTUnwrap(mentions.targets.first)
        XCTAssertEqual(BoardMentions.complete("Hi 👋 @sc", with: agent), "Hi 👋 @scout-1 ")
        XCTAssertEqual(BoardMentions.complete("Email test@example.org", with: agent), "Email test@example.org @scout-1 ")
        XCTAssertNil(BoardMentions.fragment(in: "> @sc"))
        XCTAssertEqual(BoardMentions.fragment(in: "(@sc"), "sc")
        let text = "👋 @scout-1, not@scout-1 @atlas @scout-12"
        let quoted = "> @scout-1\n`@scout-1`\n```\n@scout-1\n```"
        XCTAssertTrue(mentions.recipients(quoted).isEmpty)
        XCTAssertEqual(mentions.recipients(quoted + "\n👋 @SCOUT-1, @scout-1!"), ["@scout-1"])
        let result = mentions.formatted(text)
        XCTAssertEqual(String(result.characters), text)
        XCTAssertEqual(result.runs.filter { $0.inlinePresentationIntent == .stronglyEmphasized }.count, 1)
    }

    func testGroupMentionsOnlyWakeChannelMembersOnce() throws {
        let source = """
        {
          "channels":[{"id":"dev","group":"group","board":"lab","channel":"dev","canPost":true}],
          "sessions":[], "rosters":[],
          "agents":[
            {"id":"a","name":"Scout","handle":"scout","address":"one","channelIds":["dev"],"here":true},
            {"id":"b","name":"Atlas","handle":"atlas","address":"two","channelIds":["dev"],"here":false},
            {"id":"c","name":"Leaf","handle":"leaf","address":"three","channelIds":["ops"],"here":true}
          ],
          "teams":[
            {"handle":"crew","name":"Crew","agentIds":["a","b","c"]},
            {"handle":"ops","name":"Ops","agentIds":["c"]}
          ]
        }
        """
        let directory = try JSONDecoder().decode(MotePostDirectory.self, from: Data(source.utf8))
        let mentions = BoardMentions(directory: directory, channel: try XCTUnwrap(directory.channels.first))
        XCTAssertEqual(mentions.targets.map(\.mention), ["@atlas", "@scout", "@crew", "@here", "@everyone"])
        let team = try XCTUnwrap(mentions.suggestions("cr").first)
        XCTAssertEqual(BoardMentions.complete("Hi @cr", with: team), "Hi @crew ")
        XCTAssertEqual(mentions.recipients("@here"), ["@scout"])
        XCTAssertEqual(mentions.recipients("@crew"), ["@atlas", "@scout"])
        XCTAssertEqual(mentions.recipients("@everyone @CREW @here @atlas"), ["@atlas", "@scout"])
        XCTAssertTrue(mentions.recipients("@ops @leaf user@here `@crew`\n> @everyone").isEmpty)
        let result = mentions.formatted("@here @crew @everyone @ops")
        XCTAssertEqual(result.runs.filter { $0.inlinePresentationIntent == .stronglyEmphasized }.count, 3)
    }

    func testDirectoryWithoutAgentsRemainsReadable() throws {
        let old = #"{"channels":[],"sessions":[],"rosters":[]}"#
        let directory = try JSONDecoder().decode(MotePostDirectory.self, from: Data(old.utf8))
        XCTAssertNil(directory.agents)
        XCTAssertNil(directory.teams)
    }

    func testChatAndThreadReadForwardWhileTopicsKeepActivityOrder() {
        let feed = makeFeed([4, 3, 2, 1])
        XCTAssertEqual(feed.timeline(topics: false, excluding: nil).map(\.id), ["1", "2", "3", "4"])
        XCTAssertEqual(feed.timeline(topics: false, excluding: "1").map(\.id), ["2", "3", "4"])
        let ranked = makeFeed([1, 4, 2, 3])
        XCTAssertEqual(ranked.timeline(topics: true, excluding: nil).map(\.id), ["1", "4", "2", "3"])
    }

    func testHistoryAndLivePagesShareOneContinuousTimeline() {
        let history = makeFeed([3, 2], next: "2")
        let first = makeFeed([5, 4], next: "4").appendingHistory(history)
        XCTAssertEqual(first.timeline(topics: false, excluding: nil).map(\.id), ["2", "3", "4", "5"])
        let refreshed = makeFeed([6, 5], next: "5").appendingHistory(first)
        XCTAssertEqual(refreshed.timeline(topics: false, excluding: nil).map(\.id), ["2", "3", "4", "5", "6"])
        XCTAssertEqual(refreshed.next, "2")
        let all = refreshed.appendingHistory(makeFeed([1]))
        XCTAssertEqual(all.timeline(topics: false, excluding: nil).map(\.id), ["1", "2", "3", "4", "5", "6"])
        XCTAssertNil(all.next)
    }

    private func makeFeed(_ ids: [Int], next: String? = nil) -> MotePostFeed {
        let posts = ids.map {
            MotePostPost(id: String($0), from: "address", created: TimeInterval($0),
                         body: .init(text: "Post \($0)", replyTo: nil, data: nil, parts: nil))
        }
        return MotePostFeed(posts: posts, replies: nil, next: next)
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

extension MotePostTests {
    func testSlackHTTPProfilesKeepBotTokensOffTheLAN() throws {
        let api = APIClient()
        for url in ["http://192.168.1.4:30400", "http://localhost.example", "http://localhost@other.example"] {
            api.configure(baseURL: URL(string: url), token: "pat", workspaceId: "one")
            XCTAssertNil(BoardSlack.Proxy(api))
        }
        for url in ["https://optio.example", "http://localhost:30400", "http://127.0.0.1:30400"] {
            api.configure(baseURL: URL(string: url), token: "pat", workspaceId: "one")
            let proxy = try XCTUnwrap(BoardSlack.Proxy(api))
            XCTAssertEqual(proxy.base.url?.absoluteString, url + "/api/work/motepost/slack")
            XCTAssertEqual(proxy.base.value(forHTTPHeaderField: "x-workspace-id"), "one")
            XCTAssertEqual(proxy.base.value(forHTTPHeaderField: "Authorization"), "Bearer pat")
        }
    }

    func testSlackScopesFailClosed() throws {
        let required = "channels:read, channels:history"
        XCTAssertThrowsError(try BoardSlack.privateAccess(nil))
        XCTAssertThrowsError(try BoardSlack.privateAccess("channels:read"))
        XCTAssertThrowsError(try BoardSlack.privateAccess(required + ", chat:write"))
        XCTAssertFalse(try BoardSlack.privateAccess(required))
        XCTAssertFalse(try BoardSlack.privateAccess(required + ",groups:read"))
        XCTAssertTrue(try BoardSlack.privateAccess(required + ",groups:read,groups:history"))
    }

    func testSlackChannelVisibilityAndPagination() throws {
        let json = #"{"channels":[{"id":"C1","name":"updates"},{"id":"D1","name":"dm"},{"id":"G2","name":"group","is_mpim":true},{"id":"C3","name":"archive","is_archived":true},{"id":"C4","name":"private","is_private":true},{"id":"G5","name":"other","private":true}],"response_metadata":{"next_cursor":"part2"}}"#
        let page = try JSONDecoder().decode(BoardSlackPage.self, from: Data(json.utf8))
        XCTAssertEqual(page.cursor, "part2")
        let channels = try XCTUnwrap(page.channels)
        XCTAssertEqual(channels.filter { $0.visible(includePrivate: false) }.map(\.id), ["C1"])
        XCTAssertEqual(channels.filter { $0.visible(includePrivate: true) }.map(\.id), ["C1", "C4", "G5"])
    }

    func testSlackQuotesDefangUntrustedMetadataAndLineBreaks() throws {
        let channel = BoardSlackChannel(id: "C1", name: "@team")
        let text = "hello\r\n@here\u{0085}@atlas\u{2028}\u{60}code\u{60}\u{2029}\u{202e}@everyone"
        let message = BoardSlackMessage(ts: "123.45", user: "@admin", text: text)
        XCTAssertEqual(message.quote(in: channel),
                       "> Slack · #＠team · ＠admin · 123.45\n> hello\n> ＠here\n> ＠atlas\n> ｀code｀\n> ＠everyone")
    }
}
