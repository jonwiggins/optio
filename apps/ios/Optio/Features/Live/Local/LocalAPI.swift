import Foundation
import SwiftUI

// MARK: - Response envelopes and route-local rows

/// Trigger attached to a local blueprint (`LocalTriggerSchema` in routes/local.ts).
/// Declared here because the route's row carries `targetType`/`targetId` and a
/// `type` that includes `ticket`, which the generated `WorkflowTrigger` lacks.
struct LocalTrigger: Decodable, Hashable, Identifiable {
    let id: String
    let targetType: String?
    let targetId: String?
    let type: String
    let config: [String: AnyCodable]?
    let paramMapping: [String: AnyCodable]?
    let enabled: Bool
    let lastFiredAt: Date?
    let nextFireAt: Date?
    let createdAt: Date?
    let updatedAt: Date?

    /// Mirrors `triggerSummary()` in blueprints-section.tsx.
    var summary: String {
        let cfg = config ?? [:]
        switch type {
        case "schedule":
            return cfg["cronExpression"]?.stringValue ?? ""
        case "webhook":
            return "/api/hooks/\(cfg["path"]?.stringValue ?? "")"
        case "ticket":
            let source = cfg["source"]?.stringValue ?? "any source"
            let labels = cfg["labels"]?.arrayValue?.compactMap(\.stringValue) ?? []
            return labels.isEmpty ? source : "\(source) · \(labels.joined(separator: ", "))"
        default:
            return ""
        }
    }
}

// MARK: - Request bodies

struct CreateLocalTerminalBody: Encodable {
    var hostId: String
    var dir: String
    var title: String?
    var spec: LocalTerminalSpec
}

struct KillLocalTerminalBody: Encodable {
    var signal: String?
}

struct StartLocalTerminalBody: Encodable {
    /// Start a terminal queued for an agent slot right away, past the machine's limit.
    var now: Bool?
}

struct LocalTerminalInputBody: Encodable {
    var data: String
}

/// `GET /api/local/terminals/:id/transcript` — one page of the stored conversation.
/// `complete` is true when fewer than `limit` entries came back, i.e. the caller
/// has everything stored.
struct LocalTranscriptPage: Decodable {
    let entries: [LocalTranscriptEntry]
    let complete: Bool
    /// The session's machine is reading its conversation off disk (a finished
    /// session whose transcript was never streamed): read again shortly.
    let backfilling: Bool?
    /// With `before`: entries precede the first one returned.
    let hasEarlier: Bool?
}

/// Shared by create (POST) and update (PATCH). Nil fields are omitted, matching
/// `blueprintBodySchema` (which has no nullable fields besides `agent`).
struct LocalBlueprintBody: Encodable {
    var name: String?
    var description: String?
    var hostId: String?
    var dir: String?
    var repoUrl: String?
    var commandTemplate: String?
    var agent: LocalAgentKind?
    /// Distinguishes "leave agent alone" (nil) from "explicitly shell" (true → null).
    var clearAgent = false
    var spawnMode: LocalBlueprintSpawnMode?
    /// Agent spawns: stay open for chat (`interactive`, the default) or exit when the turn is done.
    var sessionMode: LocalAgentSessionMode?
    /// Agent spawns: per-run parameters keyed like the provider catalog (model,
    /// effort, permission mode); nil leaves them out.
    var agentOptions: [String: AnyCodable]?
    var enabled: Bool?

    private enum CodingKeys: String, CodingKey {
        case name, description, hostId, dir, repoUrl, commandTemplate, agent, spawnMode, sessionMode, agentOptions, enabled
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(description, forKey: .description)
        try c.encodeIfPresent(hostId, forKey: .hostId)
        try c.encodeIfPresent(dir, forKey: .dir)
        try c.encodeIfPresent(repoUrl, forKey: .repoUrl)
        try c.encodeIfPresent(commandTemplate, forKey: .commandTemplate)
        if let agent {
            try c.encode(agent, forKey: .agent)
        } else if clearAgent {
            try c.encodeNil(forKey: .agent)
        }
        try c.encodeIfPresent(spawnMode, forKey: .spawnMode)
        try c.encodeIfPresent(sessionMode, forKey: .sessionMode)
        try c.encodeIfPresent(agentOptions, forKey: .agentOptions)
        try c.encodeIfPresent(enabled, forKey: .enabled)
    }
}

struct SpawnLocalBlueprintBody: Encodable {
    var params: [String: String] = [:]
}

struct CreateLocalTriggerBody: Encodable {
    var type: String
    var config: [String: AnyCodable]
    var enabled: Bool? = nil
}

// MARK: - Endpoints (mirror apps/web/src/lib/api-client.ts "Optio Local" block)

extension APIClient {
    private struct HostsEnvelope: Decodable { let hosts: [LocalHost] }
    private struct TerminalsEnvelope: Decodable { let terminals: [LocalTerminal] }
    private struct TerminalEnvelope: Decodable { let terminal: LocalTerminal }
    private struct BlueprintsEnvelope: Decodable { let blueprints: [LocalBlueprint] }
    private struct BlueprintEnvelope: Decodable { let blueprint: LocalBlueprint }
    private struct TriggersEnvelope: Decodable { let triggers: [LocalTrigger] }
    private struct TriggerEnvelope: Decodable { let trigger: LocalTrigger }

    func listLocalHosts() async throws -> [LocalHost] {
        try await get("/api/local/hosts", as: HostsEnvelope.self).hosts
    }

    func deleteLocalHost(_ id: String) async throws {
        try await delete("/api/local/hosts/\(id)")
    }

    private struct HostEnvelope: Decodable { let host: LocalHost }
    private struct UpdateLocalHostBody: Encodable { var maxConcurrentAgents: Int }

    /// The machine's agent limit (`PATCH /api/local/hosts/:id`): how many agent
    /// sessions it runs at once; automation agents past it queue.
    func updateLocalHost(_ id: String, maxConcurrentAgents: Int) async throws -> LocalHost {
        try await patch("/api/local/hosts/\(id)", body: UpdateLocalHostBody(maxConcurrentAgents: maxConcurrentAgents), as: HostEnvelope.self).host
    }

    func listLocalTerminals(hostId: String? = nil, state: String? = nil) async throws -> [LocalTerminal] {
        try await get("/api/local/terminals", query: ["hostId": hostId, "state": state], as: TerminalsEnvelope.self).terminals
    }

    func getLocalTerminal(_ id: String) async throws -> LocalTerminal {
        try await get("/api/local/terminals/\(id)", as: TerminalEnvelope.self).terminal
    }

    func createLocalTerminal(_ body: CreateLocalTerminalBody) async throws -> LocalTerminal {
        try await post("/api/local/terminals", body: body, as: TerminalEnvelope.self).terminal
    }

    /// `now`: start a queued terminal right away, past the machine's agent limit.
    func startLocalTerminal(_ id: String, now: Bool = false) async throws -> LocalTerminal {
        try await post("/api/local/terminals/\(id)/start", body: StartLocalTerminalBody(now: now ? true : nil), as: TerminalEnvelope.self).terminal
    }

    /// A queued terminal becomes the next to start on its machine.
    func moveLocalTerminalToFront(_ id: String) async throws -> LocalTerminal {
        try await post("/api/local/terminals/\(id)/front", body: Empty(), as: TerminalEnvelope.self).terminal
    }

    func killLocalTerminal(_ id: String, signal: String? = nil) async throws {
        try await post("/api/local/terminals/\(id)/kill", body: KillLocalTerminalBody(signal: signal))
    }

    /// REST fallback for stdin; the stream WS is the primary path.
    func sendLocalTerminalInput(_ id: String, data: String) async throws {
        try await post("/api/local/terminals/\(id)/input", body: LocalTerminalInputBody(data: data))
    }

    func deleteLocalTerminal(_ id: String) async throws {
        try await delete("/api/local/terminals/\(id)")
    }

    private struct RenameLocalTerminalBody: Encodable { var title: String }

    /// Rename a session (`PATCH /api/local/terminals/:id`, the web's title editor).
    func renameLocalTerminal(_ id: String, title: String) async throws -> LocalTerminal {
        try await patch("/api/local/terminals/\(id)", body: RenameLocalTerminalBody(title: title), as: TerminalEnvelope.self).terminal
    }

    private struct ResumeEnvelope: Decodable { let terminal: LocalTerminal; let reused: Bool? }

    /// "Resume chat": a new interactive terminal that continues the agent's own
    /// session (`claude --resume`). `reused` when a resume that hasn't ended
    /// already exists — that one is returned instead of a second.
    func resumeLocalTerminal(_ id: String) async throws -> (terminal: LocalTerminal, reused: Bool) {
        let r = try await post("/api/local/terminals/\(id)/resume", body: Empty(), as: ResumeEnvelope.self)
        return (r.terminal, r.reused ?? false)
    }

    /// Pin a session to the top of every list until it is unpinned (`pinnedAt` set).
    func pinLocalTerminal(_ id: String) async throws -> LocalTerminal {
        try await post("/api/local/terminals/\(id)/pin", as: TerminalEnvelope.self).terminal
    }

    func unpinLocalTerminal(_ id: String) async throws -> LocalTerminal {
        try await delete("/api/local/terminals/\(id)/pin", as: TerminalEnvelope.self).terminal
    }

    /// The conversation of an agent session (prompts, replies, tool calls),
    /// distilled by the daemon from the agent CLI's own transcript. `after`
    /// fetches only entries past a seq; `before` instead fetches the last
    /// `limit` entries before one (the page's `hasEarlier` says if more precede).
    func getLocalTerminalTranscript(_ id: String, after: Int = 0, before: Int? = nil, limit: Int = 2000) async throws -> LocalTranscriptPage {
        try await get(
            "/api/local/terminals/\(id)/transcript",
            query: [
                "after": after > 0 ? String(after) : nil,
                "before": before.map(String.init),
                "limit": String(limit),
            ],
            as: LocalTranscriptPage.self
        )
    }

    func listLocalBlueprints() async throws -> [LocalBlueprint] {
        try await get("/api/local/blueprints", as: BlueprintsEnvelope.self).blueprints
    }

    func getLocalBlueprint(_ id: String) async throws -> LocalBlueprint {
        try await get("/api/local/blueprints/\(id)", as: BlueprintEnvelope.self).blueprint
    }

    func createLocalBlueprint(_ body: LocalBlueprintBody) async throws -> LocalBlueprint {
        try await post("/api/local/blueprints", body: body, as: BlueprintEnvelope.self).blueprint
    }

    func updateLocalBlueprint(_ id: String, _ body: LocalBlueprintBody) async throws -> LocalBlueprint {
        try await patch("/api/local/blueprints/\(id)", body: body, as: BlueprintEnvelope.self).blueprint
    }

    func deleteLocalBlueprint(_ id: String) async throws {
        try await delete("/api/local/blueprints/\(id)")
    }

    func spawnLocalBlueprint(_ id: String, params: [String: String] = [:]) async throws -> LocalTerminal {
        try await post("/api/local/blueprints/\(id)/spawn", body: SpawnLocalBlueprintBody(params: params), as: TerminalEnvelope.self).terminal
    }

    func listLocalBlueprintTriggers(_ id: String) async throws -> [LocalTrigger] {
        try await get("/api/local/blueprints/\(id)/triggers", as: TriggersEnvelope.self).triggers
    }

    func createLocalBlueprintTrigger(_ id: String, _ body: CreateLocalTriggerBody) async throws -> LocalTrigger {
        try await post("/api/local/blueprints/\(id)/triggers", body: body, as: TriggerEnvelope.self).trigger
    }

    func deleteLocalBlueprintTrigger(_ id: String, triggerId: String) async throws {
        try await delete("/api/local/blueprints/\(id)/triggers/\(triggerId)")
    }
}

// MARK: - Presentation helpers (mirror terminal-card.tsx / work-links.tsx)

enum LocalPresentation {
    static let activeStates: Set<LocalTerminalState> = [.pending, .launching, .running]

    /// Last two path segments of an absolute dir — enough to recognize a checkout.
    static func dirTail(_ dir: String) -> String {
        let parts = dir.split(separator: "/").filter { !$0.isEmpty }
        let tail = parts.suffix(2).joined(separator: "/")
        return tail.isEmpty ? dir : tail
    }

    static func attentionLabel(_ reason: String?) -> String {
        switch reason {
        case "stop": return "waiting for you"
        case "notification": return "wants your attention"
        case "bell": return "rang the bell"
        case "quiet": return "gone quiet — probably waiting on you"
        case "exit": return "finished — review the result"
        case "done": return "done — review the result"
        case "stale": return "went quiet a while ago"
        case "permission": return "waiting for your permission"
        case "question": return "has a question for you"
        case "auth": return "needs you to sign in"
        case "blocked": return "blocked — waiting on you"
        case "error": return "failed — review the error"
        default: return "needs you"
        }
    }

    static func stateLabel(_ t: LocalTerminal) -> String {
        if t.state == .pending, t.pendingReason == .hostOffline { return "Host offline" }
        if t.state == .pending, t.pendingReason == .capacity { return "Queued" }
        if t.state == .pending, t.pendingReason == .hold { return "Held" }
        switch t.state {
        case .pending: return "Pending"
        case .launching: return "Launching"
        case .running: return "Running"
        case .exited: return "Exited"
        case .error: return "Error"
        case .unknown: return "Unknown"
        }
    }

    /// A live terminal that is waiting on the human: the daemon's `needs_you`, or a
    /// running terminal that has gone `idle` (an agent at its prompt in a plain shell,
    /// which the daemon cannot tell from a quiet command).
    /// Pinned to the top of its lists until unpinned (`pinnedAt` set).
    static func isPinned(_ t: LocalTerminal) -> Bool {
        !(t.pinnedAt ?? "").isEmpty
    }

    static func waitsOnYou(_ t: LocalTerminal) -> Bool {
        guard !isDead(t) else { return false }
        if t.attentionState == .needsYou { return true }
        return t.state == .running && t.attentionState == .idle
    }

    /// Trailing label for a terminal that waits on you.
    static func waitingLabel(_ t: LocalTerminal) -> String {
        t.attentionState == .needsYou ? attentionLabel(t.attentionReason) : "waiting for input"
    }

    /// Terminal state → tone. Needs-you wins over everything while the process is alive.
    static func stateTone(_ t: LocalTerminal) -> Tone {
        if waitsOnYou(t) { return .accent }
        switch t.state {
        case .pending: return .idle
        case .launching, .running: return .working
        case .exited: return t.exitCode.map { $0 == 0 } ?? true ? .idle : .warning
        case .error: return .warning
        case .unknown: return .idle
        }
    }

    static func attentionTone(_ a: LocalAttentionState) -> Tone {
        switch a {
        case .needsYou: return .accent
        case .working: return .working
        case .idle, .unknown: return .idle
        }
    }

    /// Row dot: yellow while it waits on you, red on error, purple while working, none once finished.
    static func rowTone(_ t: LocalTerminal) -> Tone? {
        if waitsOnYou(t) { return .accent }
        if t.state == .error { return .warning }
        if t.state == .exited { return (t.exitCode ?? 0) == 0 ? nil : .warning }
        if t.state == .pending || t.state == .launching { return .idle }
        if t.attentionState == .working { return .working }
        return .idle
    }

    /// Ticket link merged in ahead of scanned links (`collectWorkLinks`).
    static func workLinks(_ t: LocalTerminal) -> [WorkLink] {
        let scanned = t.links
        guard let ticketUrl = t.ticketUrl, !scanned.contains(where: { $0.url == ticketUrl }) else { return scanned }
        let provider = WorkLinkProvider(rawValue: t.ticketSource ?? "github") ?? .unknown
        let label = t.ticketExternalId.map { "#\($0)" } ?? "ticket"
        return [WorkLink(url: ticketUrl, kind: .issue, provider: provider, label: label)] + scanned
    }

    /// Only a held terminal needs a person to start it: one parked on an offline
    /// host starts when it reconnects, one waiting for an agent slot when another
    /// agent on the machine finishes.
    static func canStart(_ t: LocalTerminal) -> Bool { t.state == .pending && t.pendingReason == .hold }
    /// Waiting for a free agent slot on its machine: can move to the front of
    /// the queue or start now, past the machine's limit.
    static func isQueued(_ t: LocalTerminal) -> Bool { t.state == .pending && t.pendingReason == .capacity }
    /// "next in line" / "#3 in line" from the server's queue position.
    static func queuePlace(_ t: LocalTerminal) -> String {
        guard let n = t.queuePosition else { return "in line" }
        return n == 1 ? "next in line" : "#\(Int(n)) in line"
    }
    static func canKill(_ t: LocalTerminal) -> Bool { t.state == .running || t.state == .launching }
    static func canDelete(_ t: LocalTerminal) -> Bool { t.state == .exited || t.state == .error || t.state == .pending }
    static func isDead(_ t: LocalTerminal) -> Bool { t.state == .exited || t.state == .error }
    /// A finished Claude Code / Codex run whose agent reported its own session
    /// id can be picked up again as a chat (terminal-pane.tsx `canResume`).
    static func canResume(_ t: LocalTerminal) -> Bool {
        guard t.state == .exited, case .agent(let spec) = t.spec, t.agentSessionId?.isEmpty == false else { return false }
        return spec.agent == .claudeCode || spec.agent == .codex
    }

    static func spawnSourceIcon(_ s: LocalSpawnSource) -> String {
        switch s {
        case .manual: return "person"
        case .ticket: return "ticket"
        case .trigger: return "antenna.radiowaves.left.and.right"
        case .blueprint: return "square.stack.3d.up"
        case .resume: return "arrow.counterclockwise"
        case .api: return "cpu"
        case .job: return "briefcase"
        case .task: return "arrow.triangle.pull"
        case .unknown: return "questionmark"
        }
    }

    static func agentLabel(_ a: LocalAgentKind) -> String {
        switch a {
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .cursor: return "Cursor"
        case .gemini: return "Gemini"
        case .opencode: return "OpenCode"
        case .unknown: return a.rawValue
        }
    }

    /// Relative time from the row's activity timestamp (falls back to updatedAt).
    static func activityDescription(_ t: LocalTerminal) -> String {
        (t.lastActivityAt ?? t.updatedAt).relativeDescription
    }
}

/// Small chips for PR / ticket links (`WorkLinkBadges`). Taps open the URL.
struct WorkLinkBadges: View {
    let links: [WorkLink]
    var max: Int = 3

    /// `owner/repo#519` → `PR #519`; `group/proj!45` → `MR !45`; ticket refs (`ENG-12`) as-is.
    /// The repo is implied by the terminal's directory, so the pill only carries the number.
    static func shortLabel(_ link: WorkLink) -> String {
        let label = link.label
        guard let i = label.lastIndex(where: { $0 == "#" || $0 == "!" }) else { return label }
        let number = String(label[i...])
        switch link.kind {
        case .pr: return (number.hasPrefix("!") ? "MR " : "PR ") + number
        default: return number
        }
    }

    /// GitHub PRs / issues get Octicons; GitLab, Linear and Jira links their brand.
    static func glyph(_ link: WorkLink) -> Glyph {
        switch (link.kind, link.provider) {
        case (.pr, .github): return .pr(.open)
        case (.issue, .github): return .issue(open: true)
        case (_, .gitlab): return .brand(.gitlab)
        case (_, .linear): return .brand(.linear)
        case (_, .jira): return .brand(.jira)
        case (.pr, _): return .symbol("arrow.triangle.pull")
        case (.ref, _): return .symbol("number")
        default: return .symbol("circle.circle")
        }
    }

    var body: some View {
        if !links.isEmpty {
            HStack(spacing: 4) {
                ForEach(links.prefix(max), id: \.url) { link in
                    if let url = URL(string: link.url) {
                        LinkChip(url: url, glyph: Self.glyph(link), text: Self.shortLabel(link))
                    }
                }
                if links.count > max {
                    Text("+\(links.count - max)").font(.caption2.monospaced()).foregroundStyle(.tertiary)
                }
            }
        }
    }
}
