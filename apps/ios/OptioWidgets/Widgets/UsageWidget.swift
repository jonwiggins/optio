import SwiftUI
import WidgetKit

/// "Usage limits": how far along each agent subscription is, the Overview's
/// limits panel on the home and lock screens. Claude is live from the account;
/// Codex is the latest snapshot a paired machine read off its session log.
/// Reads the active server every 15 minutes; a failed read keeps the last good
/// numbers with their time. Tapping opens Overview, where the full panel is.
struct UsageWidget: Widget {
    static let kind = WidgetKinds.usage

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: UsageTimelineProvider()) { entry in
            UsageWidgetView(entry: entry)
                .containerBackground(for: .widget) { GlanceBackground() }
                .widgetURL(DeepLink.section("overview").url)
        }
        .configurationDisplayName("Usage limits")
        .description("How much of your Claude and Codex limits you've used, and when they reset.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular])
    }
}

struct UsageEntry: TimelineEntry {
    enum State: Hashable { case signedOut, live, cached, failed, empty }

    let date: Date
    let state: State
    let snapshot: UsageGaugeSnapshot?

    /// Numbers that aren't from this read: the last good ones, or the server's own stale ones.
    var isOld: Bool { state == .cached || snapshot?.stale == true }
}

struct UsageTimelineProvider: TimelineProvider {
    func placeholder(in context: Context) -> UsageEntry { UsageFixtures.live }

    func getSnapshot(in context: Context, completion: @escaping (UsageEntry) -> Void) {
        if context.isPreview { completion(UsageFixtures.live); return }
        Task { completion(await load()) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<UsageEntry>) -> Void) {
        Task {
            let entry = await load()
            completion(Timeline(entries: [entry], policy: .after(entry.date.addingTimeInterval(15 * 60))))
        }
    }

    private func load(now: Date = .now) async -> UsageEntry {
        guard let client = SharedFetch(), let serverId = client.serverId else {
            return UsageEntry(date: now, state: .signedOut, snapshot: nil)
        }
        do {
            let snapshot = try await UsageGauges.fetch(client, now: now)
            UsageGauges.setCached(snapshot, for: serverId)
            return UsageEntry(date: now, state: snapshot.providers.isEmpty ? .empty : .live, snapshot: snapshot)
        } catch {
            if let cached = UsageGauges.cached(for: serverId), !cached.providers.isEmpty {
                return UsageEntry(date: now, state: .cached, snapshot: cached)
            }
            return UsageEntry(date: now, state: .failed, snapshot: nil)
        }
    }
}

// MARK: - Styling

enum UsageStyle {
    /// The app's severity colours: green under 50, purple to 80, yellow to 95, red above.
    static func color(_ percent: Int) -> Color {
        if percent >= 95 { return StatusColor.red }
        if percent >= 80 { return StatusColor.yellow }
        if percent >= 50 { return StatusColor.purple }
        return StatusColor.green
    }
}

// MARK: - Views

struct UsageWidgetView: View {
    let entry: UsageEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        Group {
            switch family {
            case .accessoryCircular: UsageCircular(entry: entry)
            case .accessoryRectangular: UsageRectangular(entry: entry)
            case .systemMedium: UsageMedium(entry: entry)
            default: UsageSmall(entry: entry)
            }
        }
        .glanceTypeClamp()
    }
}

/// Signed out, nothing to show yet, or the first read failed: one calm line.
private struct UsageMessage: View {
    let entry: UsageEntry

    var body: some View {
        if entry.state == .signedOut {
            SignedOutView()
        } else {
            VStack(alignment: .leading, spacing: 6) {
                UsageHeader(entry: entry)
                Spacer(minLength: 0)
                Text(entry.state == .failed ? "Can't reach Optio right now." : "No usage limits yet.")
                    .font(.subheadline).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if entry.state == .empty {
                    // Only where there is room for all of it (the medium widget).
                    ViewThatFits(in: .vertical) {
                        Text("Claude appears once the server can read your account; Codex once a machine runs it.")
                            .font(.caption2).foregroundStyle(.tertiary)
                            .fixedSize(horizontal: false, vertical: true)
                        Color.clear.frame(width: 0, height: 0)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }
}

/// "◔ Usage" on the left, "Updated 14:32" on the right when the numbers are old.
private struct UsageHeader: View {
    let entry: UsageEntry

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "gauge.with.dots.needle.33percent").font(.caption2.weight(.semibold))
            Text("Usage").font(.caption.weight(.semibold)).fixedSize()
            Spacer(minLength: 4)
            if entry.isOld, let asOf = entry.snapshot?.asOf {
                // Whole or not at all: "Updated 6:39 AM", else "6:39 AM", else nothing.
                ViewThatFits(in: .horizontal) {
                    Text("Updated \(GlanceStyle.time(asOf))").fixedSize()
                    Text(GlanceStyle.time(asOf)).fixedSize()
                    Color.clear.frame(width: 0, height: 0)
                }
                .font(.caption2)
            }
        }
        .foregroundStyle(.secondary)
    }
}

/// Claude and Codex side by side, or the one provider there is: each as a ring
/// of its window closest to the cap (the percent inside), the provider and window
/// under it, then when it resets.
struct UsageSmall: View {
    let entry: UsageEntry

    var body: some View {
        if let providers = entry.snapshot?.providers, providers.count >= 2 {
            VStack(alignment: .leading, spacing: 4) {
                UsageHeader(entry: entry)
                Spacer(minLength: 0)
                HStack(alignment: .top, spacing: 6) {
                    ForEach(providers.prefix(2)) { p in
                        if let w = p.worst { UsageRingColumn(provider: p, window: w, now: entry.date) }
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else if let worst = entry.snapshot?.worst {
            let color = UsageStyle.color(worst.window.percent)
            VStack(alignment: .leading, spacing: 4) {
                UsageHeader(entry: entry)
                HStack {
                    Spacer(minLength: 0)
                    ZStack {
                        Circle().stroke(.fill.secondary, lineWidth: 7)
                        Circle()
                            .trim(from: 0, to: CGFloat(worst.window.percent) / 100)
                            .stroke(color, style: StrokeStyle(lineWidth: 7, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                            .widgetAccentable()
                        Text("\(worst.window.percent)%")
                            .font(.headline.weight(.bold).monospacedDigit())
                            .minimumScaleFactor(0.7)
                            .lineLimit(1)
                            .padding(.horizontal, 8)
                    }
                    .frame(width: 56, height: 56)
                    Spacer(minLength: 0)
                }
                Spacer(minLength: 0)
                Text("\(worst.provider.name) · \(worst.window.label)")
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                if let reset = UsageGauges.resetsIn(worst.window.resetsAt, now: entry.date) {
                    ViewThatFits(in: .horizontal) {
                        Text("resets in \(reset)").fixedSize()
                        Text(reset).fixedSize()
                    }
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .accessibilityElement(children: .combine)
        } else {
            UsageMessage(entry: entry)
        }
    }
}

/// One provider in the small widget's pair: its worst window as a ring with the
/// percent inside, then the provider, the window and when it resets, centred.
struct UsageRingColumn: View {
    let provider: UsageGaugeProvider
    let window: UsageGaugeWindow
    var now: Date = .now

    var body: some View {
        VStack(spacing: 3) {
            UsageRing(percent: window.percent, lineWidth: 5)
                .frame(width: 50, height: 50)
            Text(provider.name)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            ViewThatFits(in: .horizontal) {
                if let reset = UsageGauges.resetsIn(window.resetsAt, now: now) {
                    Text("\(window.label) · \(reset)").fixedSize()
                }
                Text(window.label).fixedSize()
            }
            .font(.caption2.monospacedDigit())
            .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(provider.name) \(window.label): \(window.percent) percent used\(UsageGauges.resetsIn(window.resetsAt, now: now).map { ", resets in \($0)" } ?? "")")
    }
}

/// A ring filled to `percent` in its severity colour, the number inside.
struct UsageRing: View {
    let percent: Int
    var lineWidth: CGFloat = 7

    var body: some View {
        ZStack {
            Circle().stroke(.fill.secondary, lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: CGFloat(percent) / 100)
                .stroke(UsageStyle.color(percent), style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .widgetAccentable()
            Text("\(percent)%")
                .font(.subheadline.weight(.bold).monospacedDigit())
                .minimumScaleFactor(0.6)
                .lineLimit(1)
                .padding(.horizontal, lineWidth + 2)
        }
    }
}

/// Every provider's windows as meters: label and percent over a bar, when it resets beside it.
struct UsageMedium: View {
    let entry: UsageEntry

    var body: some View {
        if let snapshot = entry.snapshot, !snapshot.providers.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                UsageHeader(entry: entry)
                // Claude can carry a third, per-model window; the medium widget has room
                // for about four meters, so the first provider gives way first.
                let budget = 4
                let codexCount = snapshot.providers.dropFirst().reduce(0) { $0 + $1.windows.count }
                HStack(alignment: .top, spacing: 14) {
                    ForEach(Array(snapshot.providers.enumerated()), id: \.element.id) { index, provider in
                        let take = index == 0 ? max(2, budget - codexCount) : provider.windows.count
                        VStack(alignment: .leading, spacing: 6) {
                            Text(provider.name).font(.caption.weight(.semibold)).fixedSize()
                            ForEach(provider.windows.prefix(take)) { w in
                                UsageMeter(window: w, now: entry.date)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .topLeading)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else {
            UsageMessage(entry: entry)
        }
    }
}

/// `5h        42%` over a thin bar, `resets in 2h 10m` under it.
struct UsageMeter: View {
    let window: UsageGaugeWindow
    var now: Date = .now

    var body: some View {
        let color = UsageStyle.color(window.percent)
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(window.label).font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                    .lineLimit(1).minimumScaleFactor(0.7)
                Spacer(minLength: 2)
                Text("\(window.percent)%").font(.caption.weight(.semibold).monospacedDigit()).fixedSize()
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(.fill.secondary)
                    Capsule().fill(color).frame(width: max(4, geo.size.width * CGFloat(window.percent) / 100))
                        .widgetAccentable()
                }
            }
            .frame(height: 4)
            if let reset = UsageGauges.resetsIn(window.resetsAt, now: now) {
                ViewThatFits(in: .horizontal) {
                    Text("resets in \(reset)").fixedSize()
                    Text(reset).fixedSize()
                }
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(.tertiary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(window.label) window \(window.percent) percent used")
    }
}

/// The worst window as a gauge, its label under the percent.
struct UsageCircular: View {
    let entry: UsageEntry

    var body: some View {
        if let worst = entry.snapshot?.worst {
            Gauge(value: Double(worst.window.percent), in: 0...100) {
                Text(worst.window.label)
            } currentValueLabel: {
                Text("\(worst.window.percent)").monospacedDigit()
            }
            .gaugeStyle(.accessoryCircular)
            .widgetAccentable()
            .accessibilityLabel("\(worst.provider.name) \(worst.window.label): \(worst.window.percent) percent used")
        } else {
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: entry.state == .signedOut ? "person.crop.circle.badge.exclamationmark" : "gauge.with.dots.needle.0percent")
                    .font(.title3)
            }
        }
    }
}

/// One line per provider: `Claude  5h 42% · 7d 18%`.
struct UsageRectangular: View {
    let entry: UsageEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let providers = entry.snapshot?.providers, !providers.isEmpty {
                ForEach(providers.prefix(2)) { p in
                    ViewThatFits(in: .horizontal) {
                        line(p, windows: p.windows.count, name: true)
                        line(p, windows: 2, name: true)
                        line(p, windows: 1, name: true)
                        line(p, windows: 2, name: false)
                    }
                }
                if providers.count == 1, entry.isOld, let asOf = entry.snapshot?.asOf {
                    Text("Updated \(GlanceStyle.time(asOf))").font(.caption2).foregroundStyle(.secondary).fixedSize()
                }
            } else {
                Label("Usage", systemImage: "gauge.with.dots.needle.33percent").font(.headline).fixedSize()
                Text(entry.state == .signedOut ? "Sign in to Optio" : entry.state == .failed ? "Can't reach Optio" : "No limits yet")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func line(_ p: UsageGaugeProvider, windows: Int, name: Bool) -> some View {
        HStack(spacing: 5) {
            if name { Text(p.name).fontWeight(.semibold).widgetAccentable() }
            ForEach(Array(p.windows.prefix(windows).enumerated()), id: \.element.id) { i, w in
                if i > 0 { Text("·").foregroundStyle(.secondary) }
                (Text("\(w.label) ").foregroundStyle(.secondary) + Text("\(w.percent)%").fontWeight(.semibold))
            }
        }
        .font(.caption.monospacedDigit())
        .lineLimit(1)
        .fixedSize()
    }
}

// MARK: - Fixtures & previews

enum UsageFixtures {
    static let now = Date()
    static let claude = UsageGaugeProvider(name: "Claude", windows: [
        .init(label: "5h", percent: 42, resetsAt: now.addingTimeInterval(2 * 3600 + 600)),
        .init(label: "7d", percent: 18, resetsAt: now.addingTimeInterval(4 * 86_400 + 3 * 3600)),
    ])
    static let claudeHot = UsageGaugeProvider(name: "Claude", windows: [
        .init(label: "5h", percent: 96, resetsAt: now.addingTimeInterval(38 * 60)),
        .init(label: "7d", percent: 81, resetsAt: now.addingTimeInterval(2 * 86_400)),
        .init(label: "7d Fable", percent: 63, resetsAt: now.addingTimeInterval(2 * 86_400)),
    ])
    static let codex = UsageGaugeProvider(name: "Codex", windows: [
        .init(label: "5h", percent: 64, resetsAt: now.addingTimeInterval(3 * 3600)),
        .init(label: "7d", percent: 27, resetsAt: now.addingTimeInterval(6 * 86_400)),
    ], observedAt: now.addingTimeInterval(-20 * 60))

    static let live = UsageEntry(date: now, state: .live, snapshot: .init(providers: [claude, codex], asOf: now))
    static let hot = UsageEntry(date: now, state: .live, snapshot: .init(providers: [claudeHot, codex], asOf: now))
    static let claudeOnly = UsageEntry(date: now, state: .live, snapshot: .init(providers: [claude], asOf: now))
    static let cached = UsageEntry(date: now, state: .cached, snapshot: .init(providers: [claude, codex], asOf: now.addingTimeInterval(-50 * 60)))
    static let empty = UsageEntry(date: now, state: .empty, snapshot: .init(providers: [], asOf: now))
    static let failed = UsageEntry(date: now, state: .failed, snapshot: nil)
    static let signedOut = UsageEntry(date: now, state: .signedOut, snapshot: nil)
}

#Preview("Usage small", as: .systemSmall) { UsageWidget() } timeline: {
    UsageFixtures.live; UsageFixtures.hot; UsageFixtures.cached; UsageFixtures.empty; UsageFixtures.signedOut
}

#Preview("Usage medium", as: .systemMedium) { UsageWidget() } timeline: {
    UsageFixtures.live; UsageFixtures.hot; UsageFixtures.claudeOnly; UsageFixtures.failed
}
