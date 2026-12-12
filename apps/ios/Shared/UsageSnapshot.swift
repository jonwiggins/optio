import Foundation

// The Usage limits widget's data: Claude's live account windows
// (`GET /api/auth/usage`) and the freshest Codex snapshot a paired machine read
// off its session log (`GET /api/local/hosts`). A self-contained port of
// `collectProviderLimits` in the app's `ProviderLimits.swift`, which the widget
// extension can't see. Codable so the last good read survives in App Group
// defaults and an offline reload shows it with its time.

/// One window as the widget draws it: "5h" at 42%, resetting at …
public struct UsageGaugeWindow: Codable, Hashable, Sendable, Identifiable {
    public var label: String
    /// 0–100, whole.
    public var percent: Int
    public var resetsAt: Date?

    public var id: String { label }

    public init(label: String, percent: Int, resetsAt: Date?) {
        self.label = label
        self.percent = percent
        self.resetsAt = resetsAt
    }
}

/// One provider's windows: Claude (live) or Codex (as of a snapshot).
public struct UsageGaugeProvider: Codable, Hashable, Sendable, Identifiable {
    public var name: String
    public var windows: [UsageGaugeWindow]
    /// nil = live from the account; else when the machine read it.
    public var observedAt: Date?

    public var id: String { name }

    public init(name: String, windows: [UsageGaugeWindow], observedAt: Date? = nil) {
        self.name = name
        self.windows = windows
        self.observedAt = observedAt
    }

    public var worst: UsageGaugeWindow? { windows.max { $0.percent < $1.percent } }
}

public struct UsageGaugeSnapshot: Codable, Hashable, Sendable {
    public var providers: [UsageGaugeProvider]
    public var asOf: Date
    /// The server served its last good Claude numbers (the latest read failed).
    public var stale: Bool

    public init(providers: [UsageGaugeProvider], asOf: Date, stale: Bool = false) {
        self.providers = providers
        self.asOf = asOf
        self.stale = stale
    }

    /// The window closest to its cap, with its provider: the small widget's ring.
    public var worst: (provider: UsageGaugeProvider, window: UsageGaugeWindow)? {
        var best: (UsageGaugeProvider, UsageGaugeWindow)?
        for p in providers {
            for w in p.windows where best == nil || w.percent > best!.1.percent { best = (p, w) }
        }
        return best.map { (provider: $0.0, window: $0.1) }
    }
}

public enum UsageGauges {
    // MARK: Wire shapes (only what the widget reads)

    struct Window: Decodable { var utilization: Double?; var resetsAt: String? }
    struct ModelWindow: Decodable { var model: String; var utilization: Double?; var resetsAt: String? }
    struct Account: Decodable {
        var available: Bool?
        var fiveHour: Window?
        var sevenDay: Window?
        var sevenDayModels: [ModelWindow]?
        var stale: Bool?
        var asOf: String?
    }
    struct AccountEnvelope: Decodable { var usage: Account }
    struct CodexWindow: Decodable { var usedPercent: Double; var windowMinutes: Double?; var resetsAt: String? }
    struct Codex: Decodable { var primary: CodexWindow?; var secondary: CodexWindow?; var planType: String?; var observedAt: String }
    struct Limits: Decodable { var codex: Codex? }
    struct Host: Decodable { var agentLimits: Limits? }
    struct HostsEnvelope: Decodable { var hosts: [Host] }

    // MARK: Projection

    static func date(_ s: String?) -> Date? {
        guard let s else { return nil }
        let frac = ISO8601DateFormatter(); frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return frac.date(from: s) ?? ISO8601DateFormatter().date(from: s)
    }

    public static func percent(_ value: Double?) -> Int { Int(min(max((value ?? 0).rounded(), 0), 100)) }

    /// 300 → "5h", 10080 → "7d".
    static func label(_ minutes: Double?, fallback: String) -> String {
        guard let minutes, minutes > 0 else { return fallback }
        let m = Int(minutes)
        if m % 1440 == 0 { return "\(m / 1440)d" }
        if m % 60 == 0 { return "\(m / 60)h" }
        return "\(m)m"
    }

    static func claude(_ a: Account?) -> UsageGaugeProvider? {
        guard let a, a.available == true else { return nil }
        var windows: [UsageGaugeWindow] = []
        if let w = a.fiveHour, let v = w.utilization { windows.append(.init(label: "5h", percent: percent(v), resetsAt: date(w.resetsAt))) }
        if let w = a.sevenDay, let v = w.utilization { windows.append(.init(label: "7d", percent: percent(v), resetsAt: date(w.resetsAt))) }
        for m in a.sevenDayModels ?? [] {
            if let v = m.utilization { windows.append(.init(label: "7d \(m.model)", percent: percent(v), resetsAt: date(m.resetsAt))) }
        }
        return windows.isEmpty ? nil : UsageGaugeProvider(name: "Claude", windows: windows)
    }

    /// The freshest snapshot across machines; a window that has since reset reads 0.
    static func codex(_ hosts: [Host], now: Date) -> UsageGaugeProvider? {
        var codex: Codex?
        for h in hosts {
            guard let c = h.agentLimits?.codex else { continue }
            if codex == nil || c.observedAt > codex!.observedAt { codex = c }
        }
        guard let codex else { return nil }
        var windows: [UsageGaugeWindow] = []
        func add(_ w: CodexWindow?, fallback: String) {
            guard let w else { return }
            let reset = date(w.resetsAt).map { $0 < now } ?? false
            windows.append(.init(label: label(w.windowMinutes, fallback: fallback), percent: reset ? 0 : percent(w.usedPercent), resetsAt: reset ? nil : date(w.resetsAt)))
        }
        add(codex.primary, fallback: "5h")
        add(codex.secondary, fallback: "7d")
        return windows.isEmpty ? nil : UsageGaugeProvider(name: "Codex", windows: windows, observedAt: date(codex.observedAt))
    }

    static func snapshot(account: Account?, hosts: [Host], now: Date) -> UsageGaugeSnapshot {
        UsageGaugeSnapshot(providers: [claude(account), codex(hosts, now: now)].compactMap { $0 },
                           asOf: (account?.stale == true ? date(account?.asOf) : nil) ?? now,
                           stale: account?.stale == true)
    }

    // MARK: Fetch

    /// Both reads at once. Throws only when both fail (one provider is still worth showing).
    public static func fetch(_ client: SharedFetch, now: Date = .now) async throws -> UsageGaugeSnapshot {
        async let accountRead = Result<Account, Error>(awaiting: { try await client.get("/api/auth/usage", as: AccountEnvelope.self).usage })
        async let hostsRead = Result<[Host], Error>(awaiting: { try await client.get("/api/local/hosts", as: HostsEnvelope.self).hosts })
        let (account, hosts) = await (accountRead, hostsRead)
        if case .failure(let error) = account, case .failure = hosts { throw error }
        return snapshot(account: try? account.get(), hosts: (try? hosts.get()) ?? [], now: now)
    }

    /// "2h 10m", "3d 4h", "45m"; nil once past (or unknown).
    public static func resetsIn(_ date: Date?, now: Date = .now) -> String? {
        guard let date else { return nil }
        let diff = date.timeIntervalSince(now)
        guard diff > 0 else { return nil }
        let h = Int(diff / 3600), m = Int(diff.truncatingRemainder(dividingBy: 3600) / 60)
        if h >= 24 { return "\(h / 24)d \(h % 24)h" }
        return h > 0 ? "\(h)h \(m)m" : "\(max(m, 1))m"
    }

    // MARK: Cache (App Group defaults)

    static func cacheKey(_ serverId: String) -> String { "optio.usage.snapshot.\(serverId)" }

    public static func cached(for serverId: String) -> UsageGaugeSnapshot? {
        guard let data = SharedCredentials.defaults.data(forKey: cacheKey(serverId)) else { return nil }
        let d = JSONDecoder(); d.dateDecodingStrategy = .iso8601
        return try? d.decode(UsageGaugeSnapshot.self, from: data)
    }

    public static func setCached(_ snapshot: UsageGaugeSnapshot, for serverId: String) {
        let e = JSONEncoder(); e.dateEncodingStrategy = .iso8601
        SharedCredentials.defaults.set(try? e.encode(snapshot), forKey: cacheKey(serverId))
    }
}

private extension Result where Failure == Error {
    init(awaiting body: () async throws -> Success) async {
        do { self = .success(try await body()) } catch { self = .failure(error) }
    }
}
