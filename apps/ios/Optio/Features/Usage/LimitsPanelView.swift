import SwiftUI

// MARK: - Limits panel (dashboard/limits-panel.tsx)

/// "How far along am I?" for every agent subscription Optio can see, in one
/// card: a line per window (`5h ▮▮▮▮▯▯▯▯ 42%  2h 10m`), grouped under each
/// provider's mark. Claude is live from the account; Codex is the last snapshot
/// the daemon read from its session log (it only moves when Codex runs).
/// Renders nothing with no providers.
struct LimitsPanelView: View {
    @Environment(UsageStore.self) private var store
    @Environment(AppRouter.self) private var router
    /// Tick so "updated 12s ago" and the reset clocks stay honest while on screen.
    @State private var now = Date.now

    var body: some View {
        let providers = store.providerLimits
        if !providers.isEmpty {
            VStack(alignment: .leading, spacing: Spacing.m) {
                header
                ForEach(Array(providers.enumerated()), id: \.element.id) { index, provider in
                    if index > 0 { Divider() }
                    ProviderLimitsView(provider: provider, now: now) { router.open(.machines) }
                }
            }
            .cardSurface()
            .opacity(store.refreshing ? 0.6 : 1)
            .animation(.snappy, value: store.refreshing)
            .task {
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(5))
                    now = .now
                }
            }
        }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
            Text("Usage limits").font(.sectionHeader).foregroundStyle(.primary)
            status
            Spacer(minLength: Spacing.s)
            UsageRefreshButton()
        }
    }

    @ViewBuilder private var status: some View {
        if let error = store.refreshError {
            Text(error).font(.caption2).foregroundStyle(Tone.danger.textStyle).lineLimit(3)
        } else if store.refreshing {
            Text("checking…").font(.caption2).foregroundStyle(.tertiary)
        } else if let at = store.refreshedAt {
            Text(now.timeIntervalSince(at) < 10 ? "updated just now" : "updated \(at.relativeDescription)")
                .font(.caption2).foregroundStyle(.tertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Re-reads Claude from Anthropic (bypassing the server cache) and refetches
/// hosts so a fresh Codex snapshot shows up. A round icon button; it spins while
/// the read is out.
struct UsageRefreshButton: View {
    @Environment(UsageStore.self) private var store
    @State private var paced = false

    var body: some View {
        Button {
            Task {
                let ok = await store.refreshFresh()
                if !ok { paced = true }
            }
        } label: {
            Group {
                if store.refreshing {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold))
                }
            }
            .foregroundStyle(.secondary)
            .frame(width: 28, height: 28)
            .background(.fill.tertiary, in: Circle())
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(store.refreshing)
        .accessibilityLabel("Refresh usage")
        .alert("Usage was refreshed a moment ago", isPresented: $paced) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("Try again in a few seconds.")
        }
    }
}

/// One provider: its mark, name and plan, where the numbers come from, then a
/// line per window with the labels, bars, percents and reset clocks in columns.
private struct ProviderLimitsView: View {
    let provider: ProviderLimits
    let now: Date
    var onOpenLocal: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(alignment: .center, spacing: Spacing.s) {
                GlyphView(glyph: .agent(provider.key == .claude ? "claude-code" : "codex"), size: 16)
                    .foregroundStyle(AppTheme.secondaryText)
                Text(provider.name).font(.subheadline.weight(.semibold))
                if let plan = provider.planType {
                    Text(plan.uppercased())
                        .font(.caption2.weight(.semibold)).tracking(0.5)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(.fill.tertiary, in: Capsule())
                        .fixedSize()
                }
                Spacer(minLength: Spacing.s)
                Text(provider.observedAt.map { "as of \($0.relativeDescription)" } ?? "live")
                    .font(.caption2).foregroundStyle(.tertiary)
                    .multilineTextAlignment(.trailing)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if typeSize.isAccessibilitySize {
                ForEach(provider.windows) { w in LimitMeter(label: w.label, window: w.window, now: now) }
            } else {
                Grid(alignment: .leading, horizontalSpacing: Spacing.m, verticalSpacing: Spacing.s) {
                    ForEach(provider.windows) { w in
                        LimitLine(label: w.label, window: w.window, now: now)
                    }
                }
            }
            if provider.observedAt != nil {
                Button(action: onOpenLocal) {
                    (Text("Read from Codex on your machine; updates when it runs. ") + Text("Machines").underline())
                        .font(.caption2).foregroundStyle(.tertiary)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .buttonStyle(.plain)
            }
        }
    }
}

/// One window as a grid row: `5h  ▮▮▮▮▯▯▯▯  42%  2h 10m`. The label, percent and
/// clock are whole; the bar takes what is left.
private struct LimitLine: View {
    let label: String
    let window: LimitWindow
    var now: Date = .now

    private var pct: Int { UsageLimits.percent(window.usedPercent) }
    private var severity: UsageSeverity { UsageSeverity(percent: pct) }

    var body: some View {
        GridRow(alignment: .center) {
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                .fixedSize()
            LimitBar(percent: pct)
            Text("\(pct)%")
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(severity.isElevated ? severity.tone.textStyle : AnyShapeStyle(.primary))
                .contentTransition(.numericText())
                .fixedSize()
                .gridColumnAlignment(.trailing)
            Group {
                if let reset = UsageLimits.resetsIn(window.resetsAt, now: now) {
                    Label(reset, systemImage: "arrow.counterclockwise")
                        .labelStyle(ResetLabelStyle())
                } else {
                    Text(" ")
                }
            }
            .font(.caption2.monospacedDigit())
            .foregroundStyle(.tertiary)
            .fixedSize()
            .gridColumnAlignment(.trailing)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(label) window \(pct) percent used\(UsageLimits.resetsIn(window.resetsAt, now: now).map { ", resets in \($0)" } ?? "")")
    }
}

private struct ResetLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 2) {
            configuration.icon.font(.system(size: 8, weight: .semibold))
            configuration.title
        }
    }
}

/// A thin bar, coloured by how close the window is to its cap.
struct LimitBar: View {
    let percent: Int

    var body: some View {
        Capsule().fill(.fill.secondary)
            .overlay(alignment: .leading) {
                GeometryReader { geo in
                    Capsule().fill(UsageSeverity(percent: percent).tone.color)
                        .frame(width: max(percent > 0 ? 4 : 0, geo.size.width * CGFloat(percent) / 100))
                }
            }
            .frame(height: 6)
            .frame(minWidth: 48, maxWidth: .infinity)
            .animation(.snappy, value: percent)
    }
}

/// Label and percent over the bar, the reset under it: one window at the
/// accessibility text sizes, where the grid's columns don't fit.
struct LimitMeter: View {
    let label: String
    let window: LimitWindow
    var now: Date = .now

    private var pct: Int { UsageLimits.percent(window.usedPercent) }
    private var tone: Tone { UsageSeverity(percent: pct).tone }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            HStack(alignment: .firstTextBaseline) {
                Text(label).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                Spacer(minLength: 4)
                Text("\(pct)%")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(UsageSeverity(percent: pct).isElevated ? tone.textStyle : AnyShapeStyle(.primary))
                    .contentTransition(.numericText())
            }
            LimitBar(percent: pct)
            if let reset = UsageLimits.resetsIn(window.resetsAt, now: now) {
                Text("resets in \(reset)").font(.caption2).foregroundStyle(.tertiary)
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(label) window \(pct) percent used")
    }
}

extension UsageSeverity {
    /// The web's `tone`: success under 50, primary to 80, warning to 95, error above.
    var tone: Tone {
        switch self {
        case .low: return .success
        case .normal: return .working
        case .warning: return .warning
        case .critical: return .danger
        }
    }
}

// MARK: - Token banners (usage-panel.tsx, banners only)

/// The web's `UsagePanel` now only carries the token-refresh banners; the
/// meters live in `LimitsPanelView`. Renders nothing while both tokens work.
struct UsageTokenBanners: View {
    @Environment(UsageStore.self) private var store

    var body: some View {
        if let usage = store.usage, usage.claudeAuthFailed || usage.githubAuthFailed {
            VStack(spacing: Spacing.s) {
                if usage.claudeAuthFailed {
                    banner(
                        title: "Claude token expired",
                        message: "Agents are failing to authenticate. Renew the Claude OAuth token from the web UI (Settings → Secrets), or run scripts/update-claude-auth.sh on the host."
                    )
                }
                if usage.githubAuthFailed {
                    banner(
                        title: "GitHub token failing",
                        message: "Recent tasks hit GitHub auth errors. Rotate GITHUB_TOKEN in Settings → Secrets."
                    )
                }
            }
        }
    }

    private func banner(title: String, message: String) -> some View {
        NoticeBanner(tone: .danger, systemImage: "key.slash", title: title) {
            Text(message)
            Button("Re-check") { Task { await store.refresh(fresh: true) } }
                .font(.footnote.weight(.semibold))
                .buttonStyle(.plain)
                .foregroundStyle(AppTheme.accent)
        }
    }
}

// MARK: - Account usage pill (local/usage-chips.tsx `AccountUsagePill`)

/// Compact provider-specific limits for session headers. Tinted by the worst
/// window; tap for the full breakdown. Hidden until the store has numbers.
struct AccountUsagePill: View {
    let agent: String?
    var hostId: String? = nil
    @Environment(UsageStore.self) private var store
    @State private var showBreakdown = false

    var body: some View {
        if let provider = store.sessionLimits(agent: agent, hostId: hostId) {
            let buckets = provider.windows
            let worst = UsageLimits.percent(buckets.map(\.window.usedPercent).max())
            let severity = UsageSeverity(percent: worst)
            let stale = provider.key == .claude && store.usage?.stale == true
            Button { showBreakdown = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "gauge.with.dots.needle.33percent")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(severity.isElevated ? severity.tone.textStyle : AnyShapeStyle(.secondary))
                    Text(provider.name).foregroundStyle(.secondary)
                    ForEach(buckets) { b in
                        HStack(spacing: 3) {
                            Text(b.label).foregroundStyle(.tertiary)
                            let pct = UsageLimits.percent(b.window.usedPercent)
                            let s = UsageSeverity(percent: pct)
                            Text("\(pct)%")
                                .fontWeight(.medium)
                                .foregroundStyle(s.isElevated ? s.tone.textStyle : AnyShapeStyle(.primary))
                                .contentTransition(.numericText())
                        }
                    }
                }
                .font(.monoCaption)
                .lineLimit(1)
                .padding(.horizontal, Spacing.s)
                .padding(.vertical, 4)
                .background(severity.isElevated ? AnyShapeStyle(severity.tone.color.opacity(0.14)) : AnyShapeStyle(.fill.tertiary), in: Capsule())
                .overlay {
                    if severity.isElevated {
                        Capsule().strokeBorder(severity.tone.color.opacity(0.4), style: StrokeStyle(lineWidth: 1, dash: stale ? [3, 3] : []))
                    } else if stale {
                        Capsule().strokeBorder(.tertiary, style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    }
                }
                .opacity(stale ? 0.7 : 1)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(provider.name) usage: worst window \(worst) percent. Tap for details.")
            .sheet(isPresented: $showBreakdown) { UsageBreakdownSheet(agent: agent, hostId: hostId) }
        }
    }
}

/// The pill's expansion keeps the same provider and machine as the header.
struct UsageBreakdownSheet: View {
    let agent: String?
    var hostId: String? = nil
    @Environment(UsageStore.self) private var store
    @Environment(AppRouter.self) private var router
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.m) {
                    if let provider = store.sessionLimits(agent: agent, hostId: hostId) {
                        ProviderLimitsView(provider: provider, now: .now) { router.open(.machines) }
                            .cardSurface()
                        if provider.key == .claude { UsageRefreshButton() }
                    }
                    if UsageLimits.providerKey(for: agent) == .codex {
                        Text(hostId == nil ? "Latest snapshot from a paired machine. Updates when Codex runs." : "From this machine’s latest Codex session log. Updates when Codex runs.")
                            .font(.caption).foregroundStyle(.tertiary)
                            .padding(.horizontal, Spacing.xs)
                    } else if let usage = store.usage, usage.stale == true {
                        Text("Last known values\(usage.asOf.map { " from \(UsageLimits.staleAge($0)) ago" } ?? "") — the latest read failed (\(usage.error ?? "unavailable")); retrying automatically")
                            .font(.caption).foregroundStyle(Tone.accent.textStyle)
                            .padding(.horizontal, Spacing.xs)
                    } else {
                        Text("Account-wide, refreshed every few minutes.")
                            .font(.caption).foregroundStyle(.tertiary)
                            .padding(.horizontal, Spacing.xs)
                    }
                }
                .padding(Spacing.l)
            }
            .background(Surface.page)
            .navigationTitle(UsageLimits.providerKey(for: agent) == .codex ? "Codex usage" : "Claude usage")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .observesUsage()
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
