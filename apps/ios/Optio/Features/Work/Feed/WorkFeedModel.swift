import Foundation
import Observation

// MARK: - Endpoints (the same six the web's `useSessionsFeed` fans out to)

extension APIClient {
    private struct UnifiedEnvelope: Decodable { var tasks: [WorkFeed.UnifiedRow] }
    private struct TerminalsEnvelope: Decodable { var terminals: [WorkFeed.TerminalRow] }
    private struct BlueprintsEnvelope: Decodable { var blueprints: [WorkFeed.BlueprintRow] }
    private struct PodSessionsEnvelope: Decodable { var sessions: [WorkFeed.PodSessionRow] }
    private struct AgentsEnvelope: Decodable { var agents: [WorkFeed.AgentRow] }
    private struct HostsEnvelope: Decodable { var hosts: [WorkFeed.HostRow] }

    /// Keep successful responses even if a sibling fails. Only a temporary
    /// failure can reuse data. Empty results and lost access remove old rows.
    func sessionsFeedSources(previous: WorkFeed.Sources) async throws -> (WorkFeed.Sources, Error?, [String]) {
        async let unified = attempt { try await self.get("/api/tasks", query: ["type": "all", "limit": "200"], as: UnifiedEnvelope.self).tasks }
        async let terminals = attempt { try await self.get("/api/local/terminals", as: TerminalsEnvelope.self).terminals }
        async let blueprints = attempt { try await self.get("/api/local/blueprints", as: BlueprintsEnvelope.self).blueprints }
        async let sessions = attempt { try await self.get("/api/sessions", query: ["limit": "100"], as: PodSessionsEnvelope.self).sessions }
        async let agents = attempt { try await self.get("/api/persistent-agents", as: AgentsEnvelope.self).agents }
        async let hosts = attempt { try await self.get("/api/local/hosts", as: HostsEnvelope.self).hosts }

        let (u, t, b, s, a, h) = await (unified, terminals, blueprints, sessions, agents, hosts)
        try Task.checkCancellation()
        let failures = [
            ("tasks and jobs", u.error), ("local sessions", t.error), ("automations", b.error),
            ("pod sessions", s.error), ("agents", a.error), ("machine names", h.error),
        ].compactMap { name, error in error.map { (name, $0) } }
        if failures.contains(where: { ErrorText.isCancellation($0.1) }) { throw CancellationError() }
        let sources = WorkFeed.Sources(
            unified: u.resolved(or: previous.unified),
            localTerminals: t.resolved(or: previous.localTerminals),
            localBlueprints: b.resolved(or: previous.localBlueprints),
            podSessions: s.resolved(or: previous.podSessions),
            agents: a.resolved(or: previous.agents),
            hosts: h.resolved(or: previous.hosts)
        )
        return (sources, failures.first?.1, failures.count == 6 ? [] : failures.map { $0.0 })
    }

    private struct Attempt<T: Sendable>: Sendable {
        var value: T?
        var error: Error?

        func resolved(or previous: T) -> T where T: RangeReplaceableCollection {
            if let value { return value }
            guard let error, ErrorText.present(error)?.retryable == true else { return T() }
            return previous
        }
    }

    private func attempt<T: Sendable>(_ op: @Sendable () async throws -> T) async -> Attempt<T> {
        do { return Attempt(value: try await op(), error: nil) } catch { return Attempt(value: nil, error: error) }
    }
}

// MARK: - Screen state

/// Every session Optio knows about, merged from the per-kind endpoints and
/// polled while a screen holds it (`use-sessions-feed.ts`). Backs the Sessions
/// list and the Overview board.
@MainActor
@Observable
final class WorkFeedModel {
    private(set) var rows: [WorkRow] = []
    private(set) var loading = true
    private(set) var error: Error?
    private(set) var lastRefreshed: Date?

    private(set) var missing: [String] = []
    var pinError: String?
    @ObservationIgnored private var workspaceId: String?
    @ObservationIgnored private var previous = WorkFeed.Sources()
    @ObservationIgnored private var revision = 0
    private let api: APIClient
    private var pollTask: Task<Void, Never>?

    init(api: APIClient) {
        self.api = api
    }

    var counts: WorkCounts { WorkFeed.count(rows) }

    func rows(in view: WorkView, query: String = "") -> [WorkRow] {
        rows.filter { WorkFeed.inView($0, view) && WorkFeed.matches($0, query: query) }
    }

    func count(in view: WorkView) -> Int { rows.filter { WorkFeed.inView($0, view) }.count }

    func refresh() async {
        let scope = api.workspaceId
        if scope != workspaceId {
            workspaceId = scope
            previous = .init()
            rows = []
            error = nil
            missing = []
            loading = true
            lastRefreshed = nil
        }
        revision += 1
        let request = revision
        do {
            let (sources, failure, missing) = try await api.sessionsFeedSources(previous: previous)
            guard request == revision, scope == api.workspaceId, !Task.isCancelled else { return }
            previous = sources
            rows = WorkFeed.collect(sources)
            error = failure
            self.missing = missing
            if failure == nil { lastRefreshed = .now }
            loading = false
        } catch {
            // A cancelled poll must not replace the current data or end initial loading.
            guard request == revision, scope == api.workspaceId, !ErrorText.isCancellation(error) else { return }
            self.error = error
            loading = false
        }
    }

    /// Pin or unpin a Local session. The row moves at once; a failed call puts
    /// it back and surfaces the error.
    func togglePin(_ row: WorkRow) async {
        guard row.source == .localTerminal else { return }
        let pinned = !row.pinned
        rows = WorkFeed.applyPin(rows, sourceId: row.sourceId, pinned: pinned)
        do {
            if pinned {
                _ = try await api.pinLocalTerminal(row.sourceId)
            } else {
                _ = try await api.unpinLocalTerminal(row.sourceId)
            }
            if let index = previous.localTerminals.firstIndex(where: { $0.id == row.sourceId }) {
                previous.localTerminals[index].pinnedAt = pinned ? Date.now.ISO8601Format() : nil
            }
        } catch {
            rows = WorkFeed.applyPin(rows, sourceId: row.sourceId, pinned: !pinned)
            pinError = ErrorText.message(error, doing: pinned ? "Couldn't pin this session" : "Couldn't unpin this session")
        }
    }

    /// Polls every `interval` seconds while started. Idempotent.
    func start(every interval: Double = 30) {
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(interval))
            }
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
    }
}
