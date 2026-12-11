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

    /// Every source merged into one `Sources`. A failing endpoint contributes an
    /// empty list (the web `settle`s each call) so one broken kind never blanks
    /// the whole feed; only a failure of *all* of them is reported.
    func sessionsFeedSources() async throws -> WorkFeed.Sources {
        async let unified = attempt { try await self.get("/api/tasks", query: ["type": "all", "limit": "200"], as: UnifiedEnvelope.self).tasks }
        async let terminals = attempt { try await self.get("/api/local/terminals", as: TerminalsEnvelope.self).terminals }
        async let blueprints = attempt { try await self.get("/api/local/blueprints", as: BlueprintsEnvelope.self).blueprints }
        async let sessions = attempt { try await self.get("/api/sessions", query: ["limit": "100"], as: PodSessionsEnvelope.self).sessions }
        async let agents = attempt { try await self.get("/api/persistent-agents", as: AgentsEnvelope.self).agents }
        async let hosts = attempt { try await self.get("/api/local/hosts", as: HostsEnvelope.self).hosts }

        let (u, t, b, s, a, h) = await (unified, terminals, blueprints, sessions, agents, hosts)
        let errors = [u.error, t.error, b.error, s.error, a.error, h.error]
        if let error = u.error, errors.allSatisfy({ $0 != nil }) { throw error }
        return WorkFeed.Sources(
            unified: u.value ?? [],
            localTerminals: t.value ?? [],
            localBlueprints: b.value ?? [],
            podSessions: s.value ?? [],
            agents: a.value ?? [],
            hosts: h.value ?? []
        )
    }

    private struct Attempt<T: Sendable>: Sendable { var value: T?; var error: Error? }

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
        do {
            let sources = try await api.sessionsFeedSources()
            rows = WorkFeed.collect(sources)
            error = nil
        } catch {
            if !ErrorText.isCancellation(error) { self.error = error }
        }
        loading = false
        lastRefreshed = .now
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
            error = nil
        } catch {
            rows = WorkFeed.applyPin(rows, sourceId: row.sourceId, pinned: !pinned)
            if !ErrorText.isCancellation(error) { self.error = error }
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
