import Foundation

// The unified Sessions feed: every kind of work Optio runs, projected onto the
// five attributes the New session form asks for (When / Where / Who / Then + a
// status), so one list and one overview can show them together.
//
// A straight port of `apps/web/src/lib/sessions-feed.ts`. The rows come from the
// per-kind endpoints (unified tasks, local terminals + automations, pod
// sessions, persistent agents) and are merged client-side; a server-side read
// model can replace `WorkFeed.collect` without touching the screens.
// Pure — no networking — so `OptioTests/WorkFeedTests.swift` mirrors the
// web's `sessions-feed.test.ts`.

enum WorkSource: String, Hashable, Sendable, CaseIterable {
    case repoTask = "repo-task"
    case repoBlueprint = "repo-blueprint"
    case standalone
    case localBlueprint = "local-blueprint"
    case localTerminal = "local-terminal"
    case podSession = "pod-session"
    case persistentAgent = "persistent-agent"
}

/// needs-you first, then live, then everything by recency (`STATUS_RANK`).
enum WorkStatus: Int, Hashable, Sendable, Comparable {
    case needsYou = 0, running, queued, waiting, scheduled, paused, failed, done

    static func < (a: WorkStatus, b: WorkStatus) -> Bool { a.rawValue < b.rawValue }

    static let active: Set<WorkStatus> = [.needsYou, .running, .queued, .waiting]

    /// The web's status id (`needs_you`, `running`, …).
    var id: String {
        switch self {
        case .needsYou: return "needs_you"
        case .running: return "running"
        case .queued: return "queued"
        case .waiting: return "waiting"
        case .scheduled: return "scheduled"
        case .paused: return "paused"
        case .failed: return "failed"
        case .done: return "done"
        }
    }

    var tone: Tone {
        switch self {
        case .needsYou: return .accent
        case .running: return .working
        case .queued: return .idle
        case .waiting: return .success
        case .scheduled, .paused, .done: return .idle
        case .failed: return .warning
        }
    }
}

/// Saved filters over the feed (`WorkView`).
enum WorkView: String, Hashable, Sendable, CaseIterable, Identifiable {
    case active, recurring, agents, history, all

    var id: String { rawValue }

    var label: String {
        switch self {
        case .active: return "Active"
        case .recurring: return "Recurring"
        case .agents: return "Agents"
        case .history: return "History"
        case .all: return "All"
        }
    }
}

/// Exit conditions (`Then` in `components/session-form/model.ts`).
enum SessionThen: String, Hashable, Sendable {
    case exits
    /// A Task (or scheduled Task) with its own PR follow-through: works the PR until it merges.
    case untilMerged = "until-merged"
    case waitsForMe = "waits-for-me"
    case waitsForMessages = "waits-for-messages"

    /// Chip copy (`session-row.tsx`).
    var label: String {
        switch self {
        case .exits: return "exits"
        case .untilMerged: return "until merged"
        case .waitsForMe: return "waits for me"
        case .waitsForMessages: return "persistent"
        }
    }

    var systemImage: String {
        switch self {
        case .exits: return "rectangle.portrait.and.arrow.right"
        case .untilMerged: return "arrow.triangle.merge"
        case .waitsForMe: return "terminal"
        case .waitsForMessages: return "cpu"
        }
    }
}

struct SessionWhere: Hashable, Sendable {
    enum Target: String, Hashable, Sendable { case pod, machine }
    let target: Target
    let detail: String?
    /// On a machine: the `local_hosts` id it runs on, so the Machines screen can
    /// list each machine's work under it (`where.hostId` on the web).
    var hostId: String? = nil
    /// On a machine: the directory it runs in, as stored.
    var dir: String? = nil
    var hostName: String? = nil

    /// Chip copy: the detail, or the generic place.
    var label: String { detail ?? (target == .pod ? "Optio pod" : "machine") }
    var systemImage: String { target == .machine ? "laptopcomputer" : "server.rack" }
}

/// Where a row leads: the existing per-kind detail screen (the web's `href`).
enum WorkDestination: Hashable, Sendable, Codable {
    case task(String)
    case blueprint(String)
    case job(String)
    /// One run under a job (`/jobs/:id/runs/:runId`) — where a just-started job lands.
    case jobRun(jobId: String, runId: String)
    case localTerminal(String)
    case localBlueprint(String)
    case podSession(String)
    case agent(String)
}

struct WorkRow: Identifiable, Hashable, Sendable {
    let key: String
    let source: WorkSource
    /// Id of the underlying row (`tasks.id`, `local_terminals.id`, …).
    let sourceId: String
    /// The web route, kept for parity with the TypeScript feed.
    let href: String
    let name: String
    /// What starts it, as a short label ("now", "on a trigger", "messages").
    let when: String
    let `where`: SessionWhere
    /// Runtime id, or "terminal".
    let who: String
    let then: SessionThen
    let status: WorkStatus
    let statusLabel: String
    /// Extra one-liner: PR link, attention reason, next fire…
    let note: String?
    let prUrl: String?
    /// ISO-8601 timestamp; sorted lexically like the web.
    let lastActivity: String?
    /// Definitions that spawn runs (blueprints, automations).
    let recurring: Bool
    /// Runs spawned from a definition / task config.
    let spawned: Bool
    /// The brand the work came from (its ticket's source, the event that
    /// started it), shown on the When chip.
    var origin: Brand? = nil
    /// `open` / `merged` / `closed` for the PR chip's glyph colour.
    var prState: String? = nil
    var links: [WorkLink] = []
    /// What the list orders the row by, when it differs from `lastActivity`: a
    /// session on your machine sorts by when you last typed into it (else when
    /// it was made), so it doesn't jump as its attention state flips.
    var orderAt: String? = nil
    /// Pinned to the top of its rank until unpinned (Local sessions: `pinnedAt`).
    var pinned: Bool = false
    /// Who the work belongs to: nil = the organization's; set = one person's
    /// private work, which only they (and, read-only, workspace admins) see.
    /// `ownerName` names them for an admin's list when the server sends it.
    /// Machines and pod sessions, always their person's, carry none.
    var ownerUserId: String? = nil
    var ownerName: String? = nil

    var id: String { key }

    var destination: WorkDestination {
        switch source {
        case .repoTask: return .task(sourceId)
        case .repoBlueprint: return .blueprint(sourceId)
        case .standalone: return .job(sourceId)
        case .localTerminal: return .localTerminal(sourceId)
        case .localBlueprint: return .localBlueprint(sourceId)
        case .podSession: return .podSession(sourceId)
        case .persistentAgent: return .agent(sourceId)
        }
    }

    var whenSystemImage: String {
        switch when {
        case "now": return "play"
        case "messages": return "cpu"
        case "ticket": return "ticket"
        default: return "clock"
        }
    }

    /// The When chip's mark: the origin's brand when known, else the symbol.
    var whenGlyph: Glyph { origin.map(Glyph.brand) ?? .symbol(whenSystemImage) }

    /// Chip copy for Who (`runtimeLabel`).
    var whoLabel: String { who == "terminal" ? "terminal" : WorkFeed.runtimeLabel(who) }
    /// The runtime's logo (a terminal symbol, or a bolt for a runtime without a mark).
    var whoGlyph: Glyph { .agent(who) }
}

/// Each active counter opens exactly the rows included in its total.
enum WorkFocus {
    case needsYou, running, waiting

    func includes(_ row: WorkRow) -> Bool {
        switch self {
        case .needsYou: return row.status == .needsYou
        case .running: return row.status == .running || row.status == .queued
        case .waiting: return row.status == .waiting && row.source != .persistentAgent
        }
    }

    var symbol: String {
        switch self {
        case .needsYou: return "bell"
        case .running: return "waveform"
        case .waiting: return "clock"
        }
    }
}

struct WorkCounts: Hashable, Sendable {
    var needsYou = 0
    var running = 0
    var waiting = 0
    var recurring = 0
    var agents = 0
}

// MARK: - Source rows

/// The per-kind rows as the endpoints return them. Every field is optional so a
/// server that adds or drops a column never breaks the merge (the web reads the
/// same rows as `any`).
enum WorkFeed {
    /// `GET /api/tasks?type=all`: rows tagged `type: repo-task | repo-blueprint | standalone`.
    struct UnifiedRow: Decodable, Hashable, Sendable {
        var type: String?
        var id: String?
        var title: String?
        var name: String?
        var state: String?
        var enabled: Bool?
        var repoUrl: String?
        var agentType: String?
        var agentRuntime: String?
        var prUrl: String?
        var prState: String?
        var ticketSource: String?
        /// PR follow-through over the repo's settings ("Works until merged"); nil = the repo's.
        var autoResume: Bool?
        var runTarget: String?
        var localHostId: String?
        var localDir: String?
        var metadata: Metadata?
        var createdAt: String?
        var updatedAt: String?
        /// Nil = the organization's; set = someone's private work (`ownerName` says whose, when sent).
        var ownerUserId: String?
        var ownerName: String?

        struct Metadata: Decodable, Hashable, Sendable {
            var taskConfigId: String?
        }
    }

    /// `GET /api/local/terminals`.
    struct TerminalRow: Decodable, Hashable, Sendable {
        var id: String?
        var title: String?
        var state: String?
        var pendingReason: String?
        var attentionState: String?
        var attentionReason: String?
        var hostId: String?
        var dir: String?
        var spec: Spec?
        var spawnedBy: String?
        var blueprintId: String?
        var workflowRunId: String?
        var taskId: String?
        /// Set once a resume continues this session: the resume takes its row.
        var resumedByTerminalId: String?
        var ticketSource: String?
        var ticketUrl: String?
        var ticketExternalId: String?
        var links: [WorkLink]?
        var lastActivityAt: String?
        /// Stamped when a person types into it (throttled); opening it doesn't.
        var lastInteractedAt: String?
        /// Set while the session is pinned to the top of its lists.
        var pinnedAt: String?
        var createdAt: String?
        var updatedAt: String?

        struct Spec: Decodable, Hashable, Sendable {
            var kind: String?
            var agent: String?
            var mode: String?
        }
    }

    /// `GET /api/local/blueprints`.
    struct BlueprintRow: Decodable, Hashable, Sendable {
        var id: String?
        var name: String?
        var agent: String?
        var hostId: String?
        var dir: String?
        var sessionMode: String?
        var enabled: Bool?
        var createdAt: String?
        var updatedAt: String?
    }

    /// `GET /api/sessions`.
    struct PodSessionRow: Decodable, Hashable, Sendable {
        var id: String?
        var repoUrl: String?
        var branch: String?
        var state: String?
        var lastActivityAt: String?
        var endedAt: String?
        var createdAt: String?
    }

    /// `GET /api/persistent-agents`.
    struct AgentRow: Decodable, Hashable, Sendable {
        var id: String?
        var slug: String?
        var name: String?
        var state: String?
        var agentRuntime: String?
        var lastTurnAt: String?
        var updatedAt: String?
        var createdAt: String?
        /// Nil = the organization's; set = someone's private agent (`ownerName` says whose, when sent).
        var ownerUserId: String?
        var ownerName: String?
    }

    /// `GET /api/local/hosts` (only the name is needed here).
    struct HostRow: Decodable, Hashable, Sendable {
        var id: String?
        var name: String?
    }

    struct Sources: Hashable, Sendable {
        var unified: [UnifiedRow] = []
        var localTerminals: [TerminalRow] = []
        var localBlueprints: [BlueprintRow] = []
        var podSessions: [PodSessionRow] = []
        var agents: [AgentRow] = []
        var hosts: [HostRow] = []
    }

    // MARK: Filters

    static func inView(_ row: WorkRow, _ view: WorkView) -> Bool {
        switch view {
        case .active: return WorkStatus.active.contains(row.status)
        case .recurring: return row.recurring
        case .agents: return row.source == .persistentAgent
        case .history: return row.status == .done || row.status == .failed
        case .all: return true
        }
    }

    /// Live work first (needs you / running / queued / waiting share one rank,
    /// so a row doesn't jump when an agent flips between working and needs-you —
    /// that shows on the row and in the "N need you" count), then armed, paused,
    /// failed, done; within a rank by `orderAt ?? lastActivity`, newest first.
    static func rank(_ status: WorkStatus) -> Int {
        switch status {
        case .needsYou, .running, .queued, .waiting: return 0
        case .scheduled: return 1
        case .paused: return 2
        case .failed: return 3
        case .done: return 4
        }
    }

    static func sort(_ rows: [WorkRow]) -> [WorkRow] {
        rows.sorted { a, b in
            let ra = rank(a.status), rb = rank(b.status)
            if ra != rb { return ra < rb }
            // Pinned sessions sit above the rest of their rank, in the usual order among themselves.
            if a.pinned != b.pinned { return a.pinned }
            let ta = a.orderAt ?? a.lastActivity ?? "", tb = b.orderAt ?? b.lastActivity ?? ""
            if ta != tb { return ta > tb }
            return a.key < b.key
        }
    }

    /// The rows with one Local session pinned or unpinned, re-sorted: what the
    /// list shows the moment you tap Pin, before the server answers.
    static func applyPin(_ rows: [WorkRow], sourceId: String, pinned: Bool) -> [WorkRow] {
        sort(rows.map { row in
            guard row.source == .localTerminal, row.sourceId == sourceId else { return row }
            var next = row
            next.pinned = pinned
            return next
        })
    }

    /// The next needs-you row after `current` in visual order (wrapping), or the
    /// first one when nothing is current. Nil when nothing waits, or the only
    /// waiting row is the current one. Tapping "N need you" walks these.
    static func nextNeedsYou(_ ordered: [WorkRow], after current: String?) -> WorkRow? {
        guard ordered.contains(where: { $0.status == .needsYou }) else { return nil }
        let idx = current.flatMap { c in ordered.firstIndex { $0.key == c } } ?? -1
        for i in 1...ordered.count {
            let r = ordered[(idx + i + ordered.count) % ordered.count]
            if r.status == .needsYou { return r.key == current ? nil : r }
        }
        return nil
    }

    /// Free-text search over name, place, agent, status and note (`sessions/page.tsx`).
    static func matches(_ row: WorkRow, query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        if needle.isEmpty { return true }
        return [row.name, row.where.detail, row.who, row.statusLabel, row.note]
            .compactMap { $0 }
            .contains { $0.lowercased().contains(needle) }
    }

    static func count(_ rows: [WorkRow]) -> WorkCounts {
        var c = WorkCounts()
        for r in rows {
            if WorkFocus.needsYou.includes(r) { c.needsYou += 1 }
            if WorkFocus.running.includes(r) { c.running += 1 }
            if WorkFocus.waiting.includes(r) { c.waiting += 1 }
            if r.recurring, r.status != .paused { c.recurring += 1 }
            if r.source == .persistentAgent, r.status != .done { c.agents += 1 }
        }
        return c
    }

    // MARK: Labels

    static func shortRepo(_ url: String?) -> String? {
        guard let url, !url.isEmpty else { return nil }
        var s = url
        if let range = s.range(of: #"^https?://[^/]+/"#, options: .regularExpression) { s.removeSubrange(range) }
        if s.hasSuffix(".git") { s.removeLast(4) }
        return s
    }

    static func shortDir(_ dir: String?) -> String? {
        guard let dir, !dir.isEmpty else { return nil }
        if let range = dir.range(of: #"^/Users/[^/]+|^/home/[^/]+"#, options: .regularExpression) {
            return "~" + dir[range.upperBound...]
        }
        return dir
    }

    /// `RUNTIMES` in `session-form/model.ts`.
    static let runtimes: [(id: String, label: String)] = [
        ("claude-code", "Claude Code"),
        ("codex", "OpenAI Codex"),
        ("copilot", "GitHub Copilot"),
        ("gemini", "Google Gemini"),
        ("cursor", "Cursor"),
        ("pi", "Pi"),
        ("opencode", "OpenCode"),
        ("openclaw", "OpenClaw"),
    ]

    static func runtimeLabel(_ runtime: String) -> String {
        if runtime == "terminal" { return "terminal" }
        return runtimes.first { $0.id == runtime }?.label ?? runtime
    }

    // MARK: Status maps

    static func taskStatus(_ state: String?) -> (WorkStatus, String) {
        let state = state ?? ""
        switch state {
        case "needs_attention": return (.needsYou, "needs attention")
        case "running", "provisioning": return (.running, state)
        case "pr_opened": return (.waiting, "PR open")
        case "queued", "pending", "waiting_on_deps": return (.queued, state.replacingOccurrences(of: "_", with: " "))
        case "completed": return (.done, "completed")
        case "failed": return (.failed, "failed")
        case "cancelled": return (.done, "cancelled")
        default: return (.done, state)
        }
    }

    static func terminalStatus(_ t: TerminalRow) -> (WorkStatus, String) {
        if t.state == "error" { return (.failed, "error") }
        if t.state == "exited" { return (.done, "exited") }
        if t.state == "pending" {
            return (.queued, t.pendingReason == "host_offline" ? "host offline" : t.pendingReason == "capacity" ? "queued" : "pending")
        }
        if t.attentionState == "needs_you" { return (.needsYou, "needs you") }
        if t.attentionState == "idle" { return (.waiting, "idle") }
        return (.running, "working")
    }

    static func agentStatus(_ a: AgentRow) -> (WorkStatus, String) {
        switch a.state {
        case "running", "provisioning": return (.running, a.state ?? "")
        case "queued": return (.queued, "queued")
        case "idle": return (.waiting, "idle")
        case "paused": return (.paused, "paused")
        case "failed": return (.failed, "failed")
        case "archived": return (.done, "archived")
        default: return (.waiting, a.state ?? "idle")
        }
    }

    /// Ticket first, then discovered links, with a URL shown only once.
    static func workLinks(ticketUrl: String?, ticketSource: String?, ticketExternalId: String?, scanned: [WorkLink], prUrl: String? = nil) -> [WorkLink] {
        var links: [WorkLink] = []
        if let url = ticketUrl, !url.isEmpty {
            let isPR = url.range(of: #"/(pull|merge_requests)/[0-9]+"#, options: .regularExpression) != nil
            let id = ticketExternalId ?? ""
            let label = id.isEmpty ? "ticket" : id.allSatisfy(\.isNumber) ? "#\(id)" : id
            links.append(WorkLink(url: url, kind: isPR ? .pr : .issue,
                                  provider: WorkLinkProvider(rawValue: ticketSource ?? "github") ?? .unknown, label: label))
        }
        if let url = prUrl, let parsed = URL(string: url) {
            let gitlab = url.contains("/merge_requests/")
            links.append(WorkLink(url: url, kind: .pr, provider: gitlab ? .gitlab : .github,
                                  label: "\(gitlab ? "!" : "#")\(parsed.lastPathComponent)"))
        }
        links += scanned
        var seen = Set<String>()
        return links.filter { link in
            guard let url = URL(string: link.url), ["https", "http"].contains(url.scheme?.lowercased() ?? "") else { return false }
            let key = link.url.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return seen.insert(key).inserted
        }
    }

    // MARK: Merge

    static func collect(_ src: Sources) -> [WorkRow] {
        var hostName: [String: String] = [:]
        for h in src.hosts { if let id = h.id, let name = h.name { hostName[id] = name } }
        func machine(_ hostId: String?, _ dir: String?) -> SessionWhere {
            let parts = [hostName[hostId ?? ""], shortDir(dir)].compactMap { $0 }
            return SessionWhere(target: .machine, detail: parts.isEmpty ? nil : parts.joined(separator: " · "),
                                hostId: hostId, dir: dir, hostName: hostName[hostId ?? ""])
        }

        var rows: [WorkRow] = []

        for t in src.unified {
            let id = t.id ?? ""
            let local = t.runTarget == "local"
            let last = t.updatedAt ?? t.createdAt
            switch t.type {
            case "repo-task":
                let (status, statusLabel) = taskStatus(t.state)
                let spawned = !(t.metadata?.taskConfigId ?? "").isEmpty
                rows.append(WorkRow(
                    key: "task-\(id)", source: .repoTask, sourceId: id, href: "/tasks/\(id)",
                    name: t.title ?? "",
                    when: spawned ? "on a trigger" : (t.ticketSource ?? "").isEmpty ? "now" : "from a ticket",
                    where: local ? machine(t.localHostId, t.localDir) : SessionWhere(target: .pod, detail: shortRepo(t.repoUrl)),
                    who: t.agentType ?? "claude-code",
                    then: t.autoResume == true ? .untilMerged : .exits,
                    status: status, statusLabel: statusLabel,
                    note: t.prUrl.flatMap { $0.split(separator: "/").last }.map { "PR \($0)" },
                    prUrl: t.prUrl,
                    lastActivity: last,
                    recurring: false, spawned: spawned,
                    origin: Brand(provider: t.ticketSource),
                    prState: t.prState,
                    links: workLinks(ticketUrl: nil, ticketSource: nil, ticketExternalId: nil, scanned: src.localTerminals.filter { $0.taskId == id }.flatMap { workLinks(ticketUrl: $0.ticketUrl, ticketSource: $0.ticketSource, ticketExternalId: $0.ticketExternalId, scanned: $0.links ?? []) }, prUrl: t.prUrl),
                    ownerUserId: t.ownerUserId, ownerName: t.ownerName
                ))
            case "repo-blueprint":
                let paused = t.enabled == false
                rows.append(WorkRow(
                    key: "blueprint-\(id)", source: .repoBlueprint, sourceId: id, href: "/tasks/scheduled/\(id)",
                    name: t.name ?? t.title ?? "",
                    when: "on a trigger",
                    where: local ? machine(t.localHostId, t.localDir) : SessionWhere(target: .pod, detail: shortRepo(t.repoUrl)),
                    who: t.agentType ?? "claude-code",
                    then: t.autoResume == true ? .untilMerged : .exits,
                    status: paused ? .paused : .scheduled, statusLabel: paused ? "paused" : "armed",
                    note: t.autoResume == true ? "works each PR until it merges" : "opens a PR each run",
                    prUrl: nil,
                    lastActivity: last,
                    recurring: true, spawned: false,
                    ownerUserId: t.ownerUserId, ownerName: t.ownerName
                ))
            case "standalone":
                let paused = t.enabled == false
                rows.append(WorkRow(
                    key: "job-\(id)", source: .standalone, sourceId: id, href: "/jobs/\(id)",
                    name: t.name ?? "",
                    when: "on a trigger",
                    where: local ? machine(t.localHostId, t.localDir) : SessionWhere(target: .pod, detail: nil),
                    who: t.agentRuntime ?? "claude-code",
                    then: .exits,
                    status: paused ? .paused : .scheduled, statusLabel: paused ? "paused" : "armed",
                    note: nil,
                    prUrl: nil,
                    lastActivity: last,
                    recurring: true, spawned: false,
                    ownerUserId: t.ownerUserId, ownerName: t.ownerName
                ))
            default:
                continue
            }
        }

        for t in src.localTerminals {
            // A local Task run already has its `tasks` row above; a local Job run
            // (workflow_runs) and hand-opened terminals only exist here.
            if let taskId = t.taskId, !taskId.isEmpty { continue }
            // A session that was resumed hands its row to the resume (the same
            // session, continued).
            if let by = t.resumedByTerminalId, !by.isEmpty { continue }
            let id = t.id ?? ""
            let (status, statusLabel) = terminalStatus(t)
            let isAgent = t.spec?.kind == "agent"
            let agent = isAgent ? (t.spec?.agent ?? "terminal") : "terminal"
            let interactive = !isAgent || t.spec?.mode != "headless"
            let spawnedBy = t.spawnedBy ?? ""
            rows.append(WorkRow(
                key: "terminal-\(id)", source: .localTerminal, sourceId: id, href: "/local/\(id)",
                name: t.title ?? "Terminal",
                when: spawnedBy == "manual" || spawnedBy.isEmpty ? "now" : spawnedBy,
                where: machine(t.hostId, t.dir),
                who: agent,
                then: interactive ? .waitsForMe : .exits,
                status: status, statusLabel: statusLabel,
                note: t.attentionState == "needs_you" ? t.attentionReason : nil,
                prUrl: nil,
                lastActivity: t.lastActivityAt ?? t.updatedAt,
                recurring: false,
                spawned: !(t.blueprintId ?? "").isEmpty || !(t.workflowRunId ?? "").isEmpty,
                origin: Brand(provider: t.ticketSource),
                links: workLinks(ticketUrl: t.ticketUrl, ticketSource: t.ticketSource, ticketExternalId: t.ticketExternalId, scanned: t.links ?? []),
                orderAt: t.lastInteractedAt ?? t.createdAt,
                pinned: !(t.pinnedAt ?? "").isEmpty
            ))
        }

        for b in src.localBlueprints {
            let id = b.id ?? ""
            let paused = b.enabled == false
            rows.append(WorkRow(
                key: "automation-\(id)", source: .localBlueprint, sourceId: id, href: "/machines#automations",
                name: b.name ?? "",
                when: "on an event",
                where: machine(b.hostId, b.dir),
                who: b.agent ?? "terminal",
                then: b.sessionMode == "headless" ? .exits : .waitsForMe,
                status: paused ? .paused : .scheduled, statusLabel: paused ? "paused" : "armed",
                note: nil,
                prUrl: nil,
                lastActivity: b.updatedAt ?? b.createdAt,
                recurring: true, spawned: false
            ))
        }

        for s in src.podSessions {
            let id = s.id ?? ""
            let active = s.state == "active"
            rows.append(WorkRow(
                key: "session-\(id)", source: .podSession, sourceId: id, href: "/sessions/\(id)",
                name: s.branch ?? "Session \(id.prefix(8))",
                when: "now",
                where: SessionWhere(target: .pod, detail: shortRepo(s.repoUrl)),
                who: "terminal",
                then: .waitsForMe,
                status: active ? .waiting : .done, statusLabel: active ? "open" : "ended",
                note: nil,
                prUrl: nil,
                lastActivity: s.lastActivityAt ?? s.endedAt ?? s.createdAt,
                recurring: false, spawned: false
            ))
        }

        for a in src.agents {
            let id = a.id ?? ""
            let (status, statusLabel) = agentStatus(a)
            rows.append(WorkRow(
                key: "agent-\(id)", source: .persistentAgent, sourceId: id, href: "/agents/\(id)",
                name: a.name ?? a.slug ?? "",
                when: "messages",
                where: SessionWhere(target: .pod, detail: a.slug.map { "@\($0)" }),
                who: a.agentRuntime ?? "claude-code",
                then: .waitsForMessages,
                status: status, statusLabel: statusLabel,
                note: nil,
                prUrl: nil,
                lastActivity: a.lastTurnAt ?? a.updatedAt ?? a.createdAt,
                recurring: false, spawned: false,
                ownerUserId: a.ownerUserId, ownerName: a.ownerName
            ))
        }

        return sort(rows)
    }
}
