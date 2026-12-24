import XCTest
@testable import Optio

/// Mirrors `apps/web/src/lib/sessions-feed.test.ts`: the Swift port must project
/// every source onto the same rows, in the same order, with the same counts.
final class WorkFeedTests: XCTestCase {
    private typealias F = WorkFeed

    func testTicketAndDiscoveredPRLinksSurviveFeedDecoding() throws {
        let data = Data(#"{"id":"linked","state":"running","ticketSource":"linear","ticketUrl":"https://linear.app/acme/issue/ENG-12","ticketExternalId":"ENG-12","links":[{"url":"https://github.com/acme/app/pull/42","kind":"pr","provider":"github","label":"acme/app#42"}]}"#.utf8)
        let terminal = try JSONDecoder().decode(F.TerminalRow.self, from: data)
        var source = sources()
        source.localTerminals = [terminal]
        let row = try XCTUnwrap(F.collect(source).first { $0.sourceId == "linked" })
        XCTAssertEqual(row.links.map(\.label), ["ENG-12", "acme/app#42"])
        XCTAssertEqual(row.links.map(\.kind), [.issue, .pr])
    }

    func testReviewTicketIsAPRAndDuplicatesAreRemoved() {
        let url = "https://github.com/acme/app/pull/42"
        let links = F.workLinks(ticketUrl: url, ticketSource: "github", ticketExternalId: "acme/app#42",
                                scanned: [WorkLink(url: url + "/", kind: .pr, provider: .github, label: "#42")], prUrl: url)
        XCTAssertEqual(links.count, 1)
        XCTAssertEqual(links.first?.kind, .pr)
        XCTAssertEqual(links.first?.label, "acme/app#42")
    }

    func testOldTerminalPayloadWithoutLinksStillDecodes() throws {
        let terminal = try JSONDecoder().decode(F.TerminalRow.self, from: Data(#"{"id":"old"}"#.utf8))
        XCTAssertNil(terminal.links)
        XCTAssertTrue(F.workLinks(ticketUrl: "javascript:alert(1)", ticketSource: nil, ticketExternalId: nil, scanned: []).isEmpty)
    }

    private func sources() -> F.Sources {
        F.Sources(
            unified: [
                F.UnifiedRow(type: "repo-task", id: "t1", title: "Fix bug", state: "completed",
                             repoUrl: "https://github.com/acme/app", agentType: "codex",
                             prUrl: "https://github.com/acme/app/pull/7", updatedAt: "2026-09-01T00:00:00Z"),
                F.UnifiedRow(type: "repo-task", id: "t2", title: "Needs me", state: "needs_attention",
                             runTarget: "local", localHostId: "h1", localDir: "/Users/dev/app",
                             updatedAt: "2026-08-01T00:00:00Z"),
                F.UnifiedRow(type: "repo-blueprint", id: "b1", name: "Nightly", enabled: true, repoUrl: "x"),
                F.UnifiedRow(type: "standalone", id: "j1", name: "Report", enabled: false, agentRuntime: "gemini"),
            ],
            localTerminals: [
                F.TerminalRow(id: "lt1", title: "shell", state: "running", attentionState: "needs_you",
                              hostId: "h1", dir: "/Users/dev/notes", spec: .init(kind: "shell"),
                              spawnedBy: "manual", lastActivityAt: "2026-09-02T00:00:00Z"),
                F.TerminalRow(id: "lt2", title: "dup", state: "running",
                              spec: .init(kind: "agent", agent: "claude-code"), taskId: "t2"),
                F.TerminalRow(id: "lt3", title: "resumed", state: "exited",
                              spec: .init(kind: "agent", agent: "codex"), spawnedBy: "trigger",
                              resumedByTerminalId: "lt4"),
            ],
            localBlueprints: [
                F.BlueprintRow(id: "a1", name: "Review PRs", agent: "claude-code", hostId: "h1", enabled: true),
            ],
            podSessions: [
                F.PodSessionRow(id: "s1", repoUrl: "https://github.com/acme/app", branch: "session/x", state: "active"),
            ],
            agents: [
                F.AgentRow(id: "pa1", slug: "forge", name: "Forge", state: "idle", agentRuntime: "claude-code"),
            ],
            hosts: [F.HostRow(id: "h1", name: "M1")]
        )
    }

    func testProjectsEverySourceOntoTheSameRowShapeAndRanksNeedsYouFirst() {
        let rows = F.collect(sources())
        func row(_ key: String) -> WorkRow? { rows.first { $0.key == key } }

        XCTAssertFalse(rows.contains { $0.key == "terminal-lt2" }, "a local Task run is already its tasks row")
        XCTAssertFalse(rows.contains { $0.key == "terminal-lt3" }, "a resumed session hands its row to the resume")
        XCTAssertEqual(rows.prefix(2).map(\.status), [.needsYou, .needsYou])
        XCTAssertEqual(rows.first?.key, "terminal-lt1", "most recent needs-you first")

        XCTAssertEqual(row("task-t2")?.where, SessionWhere(target: .machine, detail: "M1 · ~/app", hostId: "h1", dir: "/Users/dev/app", hostName: "M1"))
        XCTAssertEqual(row("task-t1")?.note, "PR 7")
        XCTAssertEqual(row("task-t1")?.href, "/tasks/t1")
        XCTAssertEqual(row("job-j1")?.status, .paused)
        XCTAssertEqual(row("agent-pa1")?.then, .waitsForMessages)
        XCTAssertEqual(row("session-s1")?.who, "terminal")
        XCTAssertEqual(row("blueprint-b1")?.statusLabel, "armed")
        XCTAssertEqual(row("automation-a1")?.then, .waitsForMe)

        XCTAssertEqual(F.count(rows), WorkCounts(needsYou: 2, running: 0, waiting: 1, recurring: 2, agents: 1))

        XCTAssertEqual(rows.filter { F.inView($0, .active) }.map(\.key).sorted(),
                       ["session-s1", "task-t2", "terminal-lt1", "agent-pa1"].sorted())
        XCTAssertEqual(rows.filter { F.inView($0, .recurring) }.map(\.key).sorted(),
                       ["automation-a1", "blueprint-b1", "job-j1"].sorted())
        XCTAssertEqual(rows.filter { F.inView($0, .history) }.map(\.key), ["task-t1"])
        XCTAssertEqual(rows.filter { F.inView($0, .agents) }.map(\.key), ["agent-pa1"])
        XCTAssertEqual(rows.filter { F.inView($0, .all) }.count, rows.count)
    }

    /// Sessions keep a stable order: last typed into (else created), newest
    /// first — never regrouped by attention — with finished ones below.
    func testSessionOrderIsStableAcrossAttentionFlips() {
        func term(_ id: String, state: String = "running", attention: String? = "working",
                  interacted: String? = nil, created: String, activity: String = "2026-09-30T12:00:00Z") -> F.TerminalRow {
            F.TerminalRow(id: id, title: id, state: state, attentionState: attention, spec: .init(kind: "agent", agent: "claude-code"),
                          lastActivityAt: activity, lastInteractedAt: interacted, createdAt: created)
        }
        func order(_ terms: [F.TerminalRow]) -> [String] {
            F.collect(F.Sources(localTerminals: terms)).map(\.sourceId)
        }
        let a = term("a", created: "2026-09-01T00:00:00Z", activity: "2026-09-30T00:00:00Z")
        let b = term("b", interacted: "2026-09-20T00:00:00Z", created: "2026-08-01T00:00:00Z", activity: "2026-09-02T00:00:00Z")
        let c = term("c", created: "2026-09-10T00:00:00Z")
        let done = term("d", state: "exited", attention: nil, interacted: "2026-09-29T00:00:00Z", created: "2026-09-29T00:00:00Z")
        XCTAssertEqual(order([a, b, c, done]), ["b", "c", "a", "d"])

        // Flipping attention (or fresh output) doesn't move anything.
        let flipped = [
            term("a", attention: "needs_you", created: "2026-09-01T00:00:00Z", activity: "2026-09-30T23:00:00Z"),
            term("b", attention: "idle", interacted: "2026-09-20T00:00:00Z", created: "2026-08-01T00:00:00Z"),
            term("c", attention: "needs_you", created: "2026-09-10T00:00:00Z"),
            done,
        ]
        XCTAssertEqual(order(flipped), ["b", "c", "a", "d"])

        // Ties fall back to the key.
        let x = term("x", created: "2026-09-05T00:00:00Z"), y = term("y", created: "2026-09-05T00:00:00Z")
        XCTAssertEqual(order([y, x]), ["x", "y"])
    }

    func testNextNeedsYouWalksTheVisualOrderAndWraps() {
        let rows = F.collect(F.Sources(localTerminals: [
            F.TerminalRow(id: "1", state: "running", attentionState: "needs_you", createdAt: "2026-09-04T00:00:00Z"),
            F.TerminalRow(id: "2", state: "running", attentionState: "working", createdAt: "2026-09-03T00:00:00Z"),
            F.TerminalRow(id: "3", state: "running", attentionState: "needs_you", createdAt: "2026-09-02T00:00:00Z"),
        ]))
        XCTAssertEqual(F.nextNeedsYou(rows, after: nil)?.sourceId, "1")
        XCTAssertEqual(F.nextNeedsYou(rows, after: "terminal-1")?.sourceId, "3")
        XCTAssertEqual(F.nextNeedsYou(rows, after: "terminal-3")?.sourceId, "1")
        XCTAssertEqual(F.nextNeedsYou(rows, after: "terminal-2")?.sourceId, "3")
        let one = rows.filter { $0.sourceId != "3" }
        XCTAssertNil(F.nextNeedsYou(one, after: "terminal-1"), "the only waiting row is the current one")
        XCTAssertNil(F.nextNeedsYou(rows.filter { $0.status != .needsYou }, after: nil))
    }

    func testRowsLeadToTheirKindsDetailScreen() {
        let rows = F.collect(sources())
        func dest(_ key: String) -> WorkDestination? { rows.first { $0.key == key }?.destination }
        XCTAssertEqual(dest("task-t1"), .task("t1"))
        XCTAssertEqual(dest("blueprint-b1"), .blueprint("b1"))
        XCTAssertEqual(dest("job-j1"), .job("j1"))
        XCTAssertEqual(dest("terminal-lt1"), .localTerminal("lt1"))
        XCTAssertEqual(dest("automation-a1"), .localBlueprint("a1"))
        XCTAssertEqual(dest("session-s1"), .podSession("s1"))
        XCTAssertEqual(dest("agent-pa1"), .agent("pa1"))
    }

    func testStatusMaps() {
        XCTAssertEqual(F.taskStatus("pr_opened").0, .waiting)
        XCTAssertEqual(F.taskStatus("waiting_on_deps").1, "waiting on deps")
        XCTAssertEqual(F.taskStatus("cancelled").0, .done)
        XCTAssertEqual(F.terminalStatus(.init(state: "pending", pendingReason: "host_offline")).1, "host offline")
        XCTAssertEqual(F.terminalStatus(.init(state: "pending", pendingReason: "capacity")).1, "queued")
        XCTAssertEqual(F.terminalStatus(.init(state: "running", attentionState: "idle")).0, .waiting)
        XCTAssertEqual(F.terminalStatus(.init(state: "exited")).0, .done)
        XCTAssertEqual(F.agentStatus(.init(state: "archived")).0, .done)
        XCTAssertEqual(F.agentStatus(.init(state: nil)).1, "idle")
    }

    func testHeadlessAgentTerminalsExitAndSpawnedRunsAreMarked() {
        let rows = F.collect(F.Sources(localTerminals: [
            F.TerminalRow(id: "h", title: "headless", state: "running", attentionState: "working",
                          spec: .init(kind: "agent", agent: "codex", mode: "headless"), spawnedBy: "job", workflowRunId: "r1"),
        ]))
        XCTAssertEqual(rows.first?.then, .exits)
        XCTAssertEqual(rows.first?.who, "codex")
        XCTAssertEqual(rows.first?.when, "job")
        XCTAssertEqual(rows.first?.spawned, true)
        XCTAssertEqual(rows.first?.status, .running)
    }

    func testSearchMatchesNamePlaceAgentStatusAndNote() {
        let rows = F.collect(sources())
        XCTAssertEqual(rows.filter { F.matches($0, query: "acme") }.map(\.key).sorted(), ["session-s1", "task-t1"])
        XCTAssertEqual(rows.filter { F.matches($0, query: "GEMINI") }.map(\.key), ["job-j1"])
        XCTAssertEqual(rows.filter { F.matches($0, query: "PR 7") }.map(\.key), ["task-t1"])
        XCTAssertEqual(rows.filter { F.matches($0, query: "  ") }.count, rows.count)
    }

    func testShortLabels() {
        XCTAssertEqual(F.shortRepo("https://github.com/acme/app.git"), "acme/app")
        XCTAssertEqual(F.shortRepo("https://gitlab.example.com/group/proj"), "group/proj")
        XCTAssertNil(F.shortRepo(nil))
        XCTAssertEqual(F.shortDir("/Users/dev/app"), "~/app")
        XCTAssertEqual(F.shortDir("/home/dev/notes"), "~/notes")
        XCTAssertEqual(F.shortDir("/srv/x"), "/srv/x")
        XCTAssertEqual(F.runtimeLabel("claude-code"), "Claude Code")
        XCTAssertEqual(F.runtimeLabel("mystery"), "mystery")
    }

    func testDecodesLooseRows() throws {
        let json = #"""
        {"tasks":[{"type":"repo-task","id":"t1","title":"x","state":"running","metadata":{"taskConfigId":"c1","extra":1},"priority":5}]}
        """#.data(using: .utf8)!
        struct R: Decodable { var tasks: [WorkFeed.UnifiedRow] }
        let rows = F.collect(F.Sources(unified: try JSONDecoder().decode(R.self, from: json).tasks))
        XCTAssertEqual(rows.first?.when, "on a trigger")
        XCTAssertEqual(rows.first?.spawned, true)
    }

    @MainActor
    func testLegacySectionNamesLandOnSessionsViews() {
        XCTAssertEqual(AppRouter.section(named: "tasks")?.0, .work)
        XCTAssertEqual(AppRouter.section(named: "tasks")?.1, .all)
        XCTAssertEqual(AppRouter.section(named: "jobs")?.1, .recurring)
        XCTAssertEqual(AppRouter.section(named: "agents")?.1, .agents)
        XCTAssertEqual(AppRouter.section(named: "local")?.1, .active)
        XCTAssertEqual(AppRouter.section(named: "issues")?.0, .inbox)
        XCTAssertEqual(AppRouter.section(named: "machines")?.0, .machines)
        XCTAssertNil(AppRouter.section(named: "nope"))

        let router = AppRouter()
        XCTAssertTrue(router.handle(url: URL(string: "optio://section/sessions?view=recurring")!))
        XCTAssertEqual(router.selectedTab, .work)
        XCTAssertEqual(router.pendingSection, .work)
        XCTAssertEqual(router.pendingWorkView, .recurring)
        XCTAssertTrue(router.handle(url: URL(string: "optio://tasks/abc")!))
        XCTAssertEqual(router.pendingDetail, .init(kind: .task, id: "abc"))
        XCTAssertTrue(router.handle(url: URL(string: "optio://needs-you")!))
        XCTAssertEqual(router.pendingWorkView, .active)
        // The Usage limits widget lands on the Overview.
        XCTAssertTrue(router.handle(url: URL(string: "optio://section/overview")!))
        XCTAssertEqual(router.selectedTab, .overview)
    }

    func testTasksWithTheirOwnFollowThroughWorkUntilMerged() {
        let rows = F.collect(F.Sources(unified: [
            F.UnifiedRow(type: "repo-task", id: "t1", title: "Fix", state: "pr_opened", repoUrl: "x", autoResume: true),
            F.UnifiedRow(type: "repo-task", id: "t2", title: "Plain", state: "running", repoUrl: "x", autoResume: nil),
            F.UnifiedRow(type: "repo-blueprint", id: "b1", name: "Assign", enabled: true, repoUrl: "x", autoResume: true),
            F.UnifiedRow(type: "repo-blueprint", id: "b2", name: "Nightly", enabled: true, repoUrl: "x"),
        ]))
        let byKey = Dictionary(uniqueKeysWithValues: rows.map { ($0.key, $0) })
        XCTAssertEqual(byKey["task-t1"]?.then, .untilMerged)
        XCTAssertEqual(byKey["task-t2"]?.then, .exits)
        XCTAssertEqual(byKey["blueprint-b1"]?.then, .untilMerged)
        XCTAssertEqual(byKey["blueprint-b1"]?.note, "works each PR until it merges")
        XCTAssertEqual(byKey["blueprint-b2"]?.then, .exits)
        XCTAssertEqual(byKey["blueprint-b2"]?.note, "opens a PR each run")
        XCTAssertEqual(SessionThen.untilMerged.label, "until merged")
    }
}

// MARK: - Pinned sessions

extension WorkFeedTests {
    private func pinTerm(_ id: String, state: String = "running", created: String, pinned: String? = nil) -> F.TerminalRow {
        F.TerminalRow(id: id, title: id, state: state, attentionState: "working", spec: .init(kind: "agent", agent: "claude-code"),
                      lastActivityAt: "2026-09-30T12:00:00Z", pinnedAt: pinned, createdAt: created)
    }

    /// Pinned sessions sit above the rest of their rank (live, then finished),
    /// in the usual order among themselves; the rest keep theirs.
    func testPinnedSessionsSortFirstWithinTheirRank() {
        let rows = F.collect(F.Sources(localTerminals: [
            pinTerm("new", created: "2026-09-10T00:00:00Z"),
            pinTerm("old-pinned", created: "2026-09-01T00:00:00Z", pinned: "2026-09-30T00:00:00Z"),
            pinTerm("older-pinned", created: "2026-08-01T00:00:00Z", pinned: "2026-09-29T00:00:00Z"),
            pinTerm("done-pinned", state: "exited", created: "2026-09-05T00:00:00Z", pinned: "2026-09-29T00:00:00Z"),
            pinTerm("done", state: "exited", created: "2026-09-06T00:00:00Z"),
        ]))
        XCTAssertEqual(rows.map(\.sourceId), ["old-pinned", "older-pinned", "new", "done-pinned", "done"])
        XCTAssertEqual(rows.map(\.pinned), [true, true, false, true, false])
    }

    /// Tapping Pin moves the row at once; Unpin puts it back where its time says.
    func testApplyPinMovesARowAtOnceAndBack() {
        let rows = F.collect(F.Sources(localTerminals: [
            pinTerm("a", created: "2026-09-10T00:00:00Z"),
            pinTerm("b", created: "2026-09-01T00:00:00Z"),
        ]))
        XCTAssertEqual(rows.map(\.sourceId), ["a", "b"])
        let pinned = F.applyPin(rows, sourceId: "b", pinned: true)
        XCTAssertEqual(pinned.map(\.sourceId), ["b", "a"])
        XCTAssertTrue(pinned[0].pinned)
        XCTAssertEqual(F.applyPin(pinned, sourceId: "b", pinned: false).map(\.sourceId), ["a", "b"])
        // Only Local sessions pin; another source with the same id is untouched.
        XCTAssertEqual(F.applyPin(rows, sourceId: "nope", pinned: true).map(\.pinned), [false, false])
    }
}

extension WorkFeedTests {
    func testActiveTilesMatchTheirCountsIncludingQueuedTasksAndIdleAgents() {
        var input = sources()
        input.unified.append(.init(type: "repo-task", id: "q", state: "queued"))
        let rows = F.collect(input)
        let counts = F.count(rows)
        XCTAssertEqual(rows.filter(WorkFocus.running.includes).map(\.sourceId), ["q"])
        XCTAssertEqual(rows.filter(WorkFocus.needsYou.includes).count, counts.needsYou)
        XCTAssertEqual(rows.filter(WorkFocus.running.includes).count, counts.running)
        XCTAssertEqual(rows.filter(WorkFocus.waiting.includes).count, counts.waiting)
        XCTAssertFalse(rows.filter(WorkFocus.waiting.includes).contains { $0.source == .persistentAgent })
    }

    @MainActor
    func testOverviewAndNeedsYouLinksSelectOnlyTheRequestedFilter() throws {
        let router = AppRouter()
        router.openWork(.active, focus: .running)
        XCTAssertEqual(router.pendingWorkFocus, .running)
        XCTAssertTrue(router.handle(url: try XCTUnwrap(URL(string: "optio://needs-you"))))
        XCTAssertEqual(router.pendingWorkFocus, .needsYou)
        router.openWork(.recurring)
        XCTAssertNil(router.pendingWorkFocus)
    }

    @MainActor
    func testFeedRetainsOnlyTemporaryFailuresAndRecovers() async {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FeedProtocol.self]
        let api = APIClient(session: URLSession(configuration: config))
        api.configure(baseURL: URL(string: "https://example.invalid"), token: "dev", workspaceId: nil)
        let model = WorkFeedModel(api: api)
        FeedProtocol.status = 200
        await model.refresh()
        XCTAssertEqual(model.rows.count, 2)
        let refreshed = model.lastRefreshed
        XCTAssertNotNil(refreshed)

        FeedProtocol.status = 503
        await model.refresh()
        XCTAssertEqual(model.missing, ["tasks and jobs"])
        XCTAssertEqual(model.lastRefreshed, refreshed)
        XCTAssertEqual(model.rows.map(\.sourceId), ["task"], "A successful empty list must replace its old data")

        FeedProtocol.status = 403
        await model.refresh()
        XCTAssertTrue(model.rows.isEmpty)
        XCTAssertNotNil(model.error)

        FeedProtocol.status = 200
        await model.refresh()
        XCTAssertNil(model.error)
        XCTAssertTrue(model.missing.isEmpty)
        XCTAssertEqual(model.rows.count, 2)
        api.workspaceId = "other"
        FeedProtocol.status = 503
        await model.refresh()
        XCTAssertTrue(model.rows.isEmpty, "Never reuse a different workspace’s rows")
    }
}

private final class FeedProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var status = 200
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url!
        let status = url.path == "/api/tasks" ? Self.status : 200
        let data = Data("""
            {"tasks":[{"type":"repo-task","state":"running","id":"task"}],
             "agents":\(Self.status == 200 ? #"[{"id":"agent","state":"running"}]"# : "[]"),
             "blueprints":[],"terminals":[],"hosts":[],"sessions":[]}
            """.utf8)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
