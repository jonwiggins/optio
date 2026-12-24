import SwiftUI

/// The overview's centre: one board over the unified sessions feed
/// (`dashboard/sessions-board.tsx`). Five tiles (each a saved view of the
/// Sessions list), then what's alive right now, then the recurring and
/// persistent sessions that will wake on their own. Emits `List` sections, so
/// it sits inside the Overview's grouped list.
struct SessionsBoardSections: View {
    let feed: WorkFeedModel
    var onNewSession: () -> Void
    @Environment(AppRouter.self) private var router
    @Environment(SessionStore.self) private var session
    @Environment(\.dynamicTypeSize) private var typeSize

    private var counts: WorkCounts { feed.counts }
    private var active: [WorkRow] { Array(feed.rows(in: .active).prefix(8)) }
    private var recurring: [WorkRow] { Array(feed.rows(in: .recurring).prefix(5)) }
    private var agents: [WorkRow] { Array(feed.rows(in: .agents).prefix(5)) }
    private var placeholder: Bool { feed.loading && feed.rows.isEmpty }

    var body: some View {
        Section {
            if placeholder {
                SkeletonStrip(labels: ["Need you", "Running", "Waiting", "Recurring", "Agents"])
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            } else {
                let items = [
                    StatItem("Need you", counts.needsYou, tone: .accent, key: "needsYou"),
                    StatItem("Running", counts.running, key: "running"),
                    StatItem("Waiting", counts.waiting, key: "waiting"),
                    StatItem("Recurring", counts.recurring, key: "recurring"),
                    StatItem("Agents", counts.agents, key: "agents"),
                ]
                Group {
                    if typeSize.isAccessibilitySize {
                        StatStrip(items: items, onSelect: open)
                    } else {
                        CountBar(items: items, onSelect: open)
                    }
                }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            }
            WorkRefreshNotice(model: feed)
                .listRowBackground(Color.clear)
        }

        Section {
            if active.isEmpty, feed.error == nil {
                Text(placeholder ? "Loading…" : "Nothing running or waiting on you right now.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, Spacing.m)
                    .listRowBackground(Color.clear)
            } else {
                ForEach(active) { row in slimRow(row) }
            }
        } header: {
            // "Active now · N          All ›  + New work" (work-board.tsx header).
            HStack(spacing: Spacing.m) {
                SectionHeader(title: "Active now", detail: active.isEmpty ? nil : "\(feed.count(in: .active))") { router.openWork(.active) }
                // Viewers are read-only: no New work (Android hides it too).
                if session.canCreateWork {
                    Button(action: onNewSession) {
                        Label("New work", systemImage: "plus")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(AppTheme.accent)
                    }
                    .buttonStyle(.plain)
                }
            }
            .textCase(nil)
        }

        // Recurring and persistent agents sit side by side on the web; stacked here.
        miniList("Recurring", rows: recurring, view: .recurring, empty: "No schedules or event triggers yet.")
        miniList("Persistent agents", rows: agents, view: .agents, empty: "No persistent agents yet.")
    }

    private func open(_ item: StatItem) {
        switch item.key {
        case "needsYou": router.openWork(.active, focus: .needsYou)
        case "running": router.openWork(.active, focus: .running)
        case "waiting": router.openWork(.active, focus: .waiting)
        case "recurring": router.openWork(.recurring)
        case "agents": router.openWork(.agents)
        default: router.openWork(.active)
        }
    }

    /// The Work list's slim row: who, name, state · place, age. The details are
    /// one tap away, so a phone shows a screenful of sessions instead of three cards.
    private func slimRow(_ row: WorkRow) -> some View {
        NavigationLink(value: row.destination) { WorkRowCompactView(row: row) }
            .listRowInsets(EdgeInsets(top: 6, leading: Spacing.m, bottom: 6, trailing: Spacing.m))
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] + 38 }
    }

    private func miniList(_ title: String, rows: [WorkRow], view: WorkView, empty: String) -> some View {
        Section {
            if rows.isEmpty, feed.error == nil, !placeholder {
                Text(empty).font(.footnote).foregroundStyle(.secondary).listRowBackground(Color.clear)
            } else {
                ForEach(rows) { row in slimRow(row) }
            }
        } header: {
            SectionHeader(title: title, detail: "\(feed.count(in: view))") { router.openWork(view) }.textCase(nil)
        }
    }
}

/// The board's counts in one slim card: five numbers over their names, each a
/// way into its view of the Work list. A phone gets one row instead of three rows
/// of tiles.
struct CountBar: View {
    let items: [StatItem]
    var onSelect: (StatItem) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tapCount = 0

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    Surface.border.frame(width: 0.5).padding(.vertical, Spacing.s)
                }
                Button {
                    tapCount += 1
                    onSelect(item)
                } label: {
                    VStack(spacing: 2) {
                        Text(item.value)
                            .font(.system(.title3, design: .rounded).weight(.semibold).monospacedDigit())
                            .foregroundStyle(item.isZero ? AnyShapeStyle(AppTheme.mutedText) : item.tone?.textStyle ?? AnyShapeStyle(Color.primary))
                            .contentTransition(.numericText())
                            .animation(reduceMotion ? nil : .snappy, value: item.value)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                        Text(item.label)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(AppTheme.secondaryText)
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Spacing.m)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(item.label): \(item.value)")
            }
        }
        .padding(.horizontal, Spacing.xs)
        .background(Surface.card, in: Radius.cardShape)
        .overlay { Radius.cardShape.strokeBorder(Surface.border, lineWidth: 0.5) }
        .sensoryFeedback(.selection, trigger: tapCount)
    }
}
