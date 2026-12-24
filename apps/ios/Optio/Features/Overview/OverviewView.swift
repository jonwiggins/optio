import Charts
import SwiftUI

/// The Overview tab, a mirror of `apps/web/src/app/page.tsx` top to bottom:
/// header (title, feed-count subtitle, refresh, new session) →
/// usage limits → the sessions board (five tiles, active sessions, recurring +
/// persistent agents) → token banners → cluster summary → recent. The dashboard
/// model polls every 10 seconds while visible, the feed every 15, usage every 60.
struct OverviewView: View {
    @Environment(APIClient.self) private var api
    @Environment(AppRouter.self) private var router
    @Environment(UsageStore.self) private var usage
    @Environment(SessionStore.self) private var session
    @State private var model = OverviewModel()
    @State private var feed: WorkFeedModel?
    @State private var showNew = false
    @State private var refreshing = false

    var body: some View {
        NavigationStack {
            Group {
                // Nothing loaded yet: say why, or show that it is loading. (Not
                // "Welcome": a server that can't be reached is not an empty one.)
                if model.taskStats == nil, model.loading || model.error != nil {
                    if let error = model.error {
                        ErrorPage(error: error, what: "the overview") { Task { await model.refresh(api: api) } }
                    } else {
                        List {
                            Section { SkeletonStrip(labels: ["Need you", "Running", "Waiting", "Recurring", "Agents"]) }
                                .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                            Section { SkeletonRows() }
                        }
                        .listStyle(.insetGrouped)
                    }
                } else if model.isFirstRun, model.error == nil, let feed, !feed.loading, feed.error == nil, feed.rows.isEmpty {
                    welcome
                } else {
                    content
                }
            }
            .navigationTitle("Overview")
            .navigationSubtitleIfAvailable(subtitleText)
            .hubChrome()
            .serverSwitcherToolbar()
            .navigationDestination(for: DashRecentTask.self) { TaskDetailView(taskId: $0.id) }
            .navigationDestination(for: LocalRoute.self) { route in
                if case .terminal(let id) = route { LocalTerminalScreen(terminalId: id, hosts: model.localHosts) }
            }
            .workDestinations()
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    AskOptioButton()
                    Button { Task { await refreshAll() } } label: {
                        if refreshing { ProgressView().controlSize(.small) }
                        else { Label("Refresh", systemImage: "arrow.clockwise") }
                    }
                    .accessibilityLabel(refreshing ? "Refreshing" : "Refresh")
                    .disabled(refreshing)
                    // Viewers are read-only: no "+" (Android hides it too).
                    if session.canCreateWork {
                        Button { showNew = true } label: { Label("New work", systemImage: "plus") }
                    }
                }
            }
            .sheet(isPresented: $showNew) { NewWorkSheet() }
            .observesUsage()
            .task {
                if feed == nil { feed = WorkFeedModel(api: api) }
                feed?.start()
                while !Task.isCancelled {
                    await model.refresh(api: api)
                    try? await Task.sleep(for: .seconds(10))
                }
            }
            .onAppear { feed?.start() }
            .onDisappear { feed?.stop() }
        }
    }

    /// The header's refresh button: dashboard data, the feed and (fresh) usage at once.
    private func refreshAll() async {
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        async let dash: Void = model.refresh(api: api)
        async let rows: Void = feed?.refresh() ?? ()
        async let limits: Bool = usage.refreshFresh()
        _ = await (dash, rows, limits)
    }

    // MARK: Sections

    private var content: some View {
        List {
            Section {
                if #unavailable(iOS 26) {
                    subtitle
                        .listRowInsets(EdgeInsets(top: 0, leading: Spacing.l, bottom: Spacing.s, trailing: Spacing.l))
                        .listRowBackground(Color.clear)
                }
                ActiveServerCard(hostsOnline: model.hasLocal ? model.localHostsOnline : nil, hostsTotal: model.hasLocal ? model.localHosts.count : nil)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                if let error = model.error {
                    ErrorRow(error: error, what: "the overview") { Task { await model.refresh(api: api) } }
                        .listRowBackground(Color.clear)
                }
            }

            if !usage.providerLimits.isEmpty {
                Section {
                    LimitsPanelView()
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
            }

            if let feed {
                SessionsBoardSections(feed: feed) { showNew = true }
            }

            if let u = usage.usage, u.claudeAuthFailed || u.githubAuthFailed {
                Section {
                    UsageTokenBanners()
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
            }

            Section {
                ClusterSummaryCard(
                    cluster: model.cluster,
                    forbidden: model.clusterForbidden,
                    totalCost: model.totalRecentCost,
                    history: model.metricsHistory
                )
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            } header: {
                SectionHeader(title: "Cluster", action: model.clusterForbidden ? nil : { router.open(.cluster) }).textCase(nil)
            }

            Section {
                if model.recentTasks.isEmpty {
                    EmptyState(title: "No tasks yet", systemImage: "checklist", message: "Start work that opens a PR in one of your repos.", actionTitle: session.canCreateWork ? "New work" : nil) { showNew = true }
                        .listRowBackground(Color.clear)
                } else {
                    ForEach(model.recentTasks) { task in
                        NavigationLink(value: task) { RecentTaskRow(task: task) }
                    }
                }
            } header: {
                SectionHeader(title: "Recent") { router.openWork(.history) }.textCase(nil)
            }

            OtherServersSection()
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Surface.page)
        .refreshable {
            await model.refresh(api: api)
            await feed?.refresh()
            await usage.refresh()
        }
    }

    private var counts: WorkCounts { feed?.counts ?? WorkCounts() }

    /// "N running · N waiting · N need you · N recurring" (the web's page subtitle).
    private var subtitleText: String {
        let c = counts
        var s = "\(c.running) running"
        if c.waiting > 0 { s += " · \(c.waiting) waiting" }
        if c.needsYou > 0 { s += " · \(c.needsYou) need\(c.needsYou == 1 ? "s" : "") you" }
        if c.recurring > 0 { s += " · \(c.recurring) recurring" }
        return s
    }

    /// Same line for iOS < 26, with "waiting" in green and "need you" in accent.
    private var subtitle: some View {
        let c = counts
        return HStack(spacing: 6) {
            Text("\(c.running) running").contentTransition(.numericText())
            if c.waiting > 0 {
                Text("·").foregroundStyle(.tertiary)
                Text("\(c.waiting) waiting").foregroundStyle(Tone.success.textStyle)
            }
            if c.needsYou > 0 {
                Text("·").foregroundStyle(.tertiary)
                Text("\(c.needsYou) need\(c.needsYou == 1 ? "s" : "") you")
                    .foregroundStyle(Tone.accent.textStyle)
                    .contentTransition(.numericText())
            }
            if c.recurring > 0 {
                Text("·").foregroundStyle(.tertiary)
                Text("\(c.recurring) recurring")
            }
        }
        .font(.subheadline)
        .foregroundStyle(.secondary)
    }

    /// `welcome-hero.tsx`: a truly empty install (no tasks, no local terminals).
    private var welcome: some View {
        ScrollView {
            VStack(spacing: Spacing.l) {
                Image(systemName: "sparkles")
                    .font(.largeTitle.weight(.thin))
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(.secondary)
                Text("Welcome to Optio").font(.title2.weight(.semibold))
                Text(model.repoCount == 0
                     ? "Add a repository or pair a machine, then start your first work to get an AI agent going."
                     : "\(model.repoCount ?? 0) \(model.repoCount == 1 ? "repo" : "repos") connected. Start something.")
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
                if session.canCreateWork {
                    Button("New work") { showNew = true }.buttonStyle(.borderedProminent).buttonBorderShape(.capsule).tint(AppTheme.accent)
                }
                UsageTokenBanners()
            }
            .padding()
            .frame(maxWidth: .infinity)
        }
        .refreshable { await model.refresh(api: api) }
    }
}

private extension View {
    @ViewBuilder
    func navigationSubtitleIfAvailable(_ text: String) -> some View {
        if #available(iOS 26, *) {
            self.navigationSubtitle(text)
        } else {
            self
        }
    }
}

// MARK: - Cluster summary (cluster-summary.tsx)

struct ClusterSummaryCard: View {
    let cluster: ClusterOverview?
    let forbidden: Bool
    let totalCost: Double
    let history: [MetricsSample]
    @State private var showMetrics = false

    var body: some View {
        if forbidden {
            HStack(spacing: Spacing.s) {
                Image(systemName: "lock").foregroundStyle(.secondary)
                Text("Cluster summary is available to workspace admins.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .cardSurface()
        } else if let cluster {
            let s = cluster.summary
            let node = cluster.nodes.first
            VStack(alignment: .leading, spacing: Spacing.m) {
                HStack(alignment: .firstTextBaseline) {
                    if let node {
                        Text(node.name).font(.monoFootnote).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle)
                    }
                    Spacer()
                    if totalCost > 0 {
                        Text(Cost.format(totalCost)).font(.statValue).contentTransition(.numericText())
                        Text("recent").font(.caption).foregroundStyle(.secondary)
                    }
                }
                LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible()), GridItem(.flexible())], alignment: .leading, spacing: Spacing.s) {
                    metric("Nodes", "\(s.readyNodes)/\(s.totalNodes)", tone: s.readyNodes < s.totalNodes ? .warning : nil)
                    metric("Pods", "\(s.runningPods)/\(s.totalPods)")
                    metric("Agents", "\(s.agentPods)")
                    if let node {
                        if let cpu = node.cpuPercent?.value {
                            metric("CPU", "\(Int(cpu))% · \(formatLoose(node.cpu)) cores")
                        } else {
                            metric("CPU", "\(formatLoose(node.cpu)) cores")
                        }
                        if let used = node.memoryUsedGi?.value {
                            metric("Memory", "\(fmt1(used)) / \(fmt1(node.memoryTotalGi?.value ?? 0)) Gi")
                        } else {
                            metric("Memory", InsightsFormat.k8sResource(node.memory))
                        }
                    }
                    metric("Infra", "\(s.infraPods)")
                }
                if node != nil {
                    Button {
                        withAnimation(.snappy) { showMetrics.toggle() }
                    } label: {
                        Label(showMetrics ? "Hide metrics" : "Show metrics", systemImage: showMetrics ? "chevron.up" : "chart.xyaxis.line")
                            .font(.footnote)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                }
                if showMetrics {
                    Divider()
                    if cluster.metricsAvailable == false {
                        Text("metrics-server not detected — CPU and memory charts unavailable.")
                            .font(.footnote).foregroundStyle(.tertiary)
                    } else if history.count > 1 {
                        MiniLine(label: "CPU", values: history.map { ($0.time, $0.cpuPercent ?? 0) }, suffix: "%", max: 100, color: ChartPalette.color(0))
                        MiniLine(label: "Memory", values: history.map { ($0.time, $0.memoryPercent ?? 0) }, suffix: "%", max: 100, color: ChartPalette.color(1))
                        MiniLine(label: "Pods", values: history.map { ($0.time, Double($0.pods)) }, suffix: "", max: nil, color: ChartPalette.color(2))
                        Text("\(history.count) samples · refreshing every 10s")
                            .font(.caption2).foregroundStyle(.tertiary)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    } else {
                        Text("Collecting metrics — graphs appear in a few seconds.")
                            .font(.footnote).foregroundStyle(.tertiary)
                    }
                }
            }
            .cardSurface()
        }
    }

    private func metric(_ label: String, _ value: String, tone: Tone? = nil) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(value).font(.subheadline.weight(.medium).monospacedDigit()).foregroundStyle(tone?.textStyle ?? AnyShapeStyle(.primary)).lineLimit(1).minimumScaleFactor(0.8)
            Text(label).font(.caption).foregroundStyle(.secondary)
        }
    }

    private func formatLoose(_ v: LooseDouble?) -> String {
        guard let d = v?.value else { return "?" }
        return d == d.rounded() ? String(Int(d)) : fmt1(d)
    }

    private func fmt1(_ d: Double) -> String { String(format: "%.1f", d) }
}

/// A compact single-series line-with-area chart for the metrics history.
private struct MiniLine: View {
    let label: String
    let values: [(Date, Double)]
    let suffix: String
    let max: Double?
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(label).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Text("\(Int(values.last?.1 ?? 0))\(suffix)").font(.caption.weight(.medium).monospacedDigit()).contentTransition(.numericText())
            }
            Chart {
                ForEach(Array(values.enumerated()), id: \.offset) { _, v in
                    AreaMark(x: .value("Time", v.0), y: .value(label, v.1))
                        .foregroundStyle(color.opacity(ChartPalette.areaOpacity))
                        .interpolationMethod(.monotone)
                    LineMark(x: .value("Time", v.0), y: .value(label, v.1))
                        .foregroundStyle(color)
                        .lineStyle(StrokeStyle(lineWidth: 1.5))
                        .interpolationMethod(.monotone)
                }
            }
            .chartXAxis(.hidden)
            .chartYAxis(.hidden)
            .chartYScale(domain: 0...(max ?? Swift.max(values.map(\.1).max() ?? 1, 1)))
            .frame(height: 44)
        }
    }
}

// MARK: - Recent tasks (recent-tasks.tsx)

private struct RecentTaskRow: View {
    let task: DashRecentTask

    private var trailing: (String, Tone?)? {
        switch task.state {
        case "completed": return ("Done", nil)
        case "failed": return ("Failed", .warning)
        case "needs_attention": return ("Needs you", .accent)
        case "cancelled": return ("Cancelled", nil)
        default: return (task.createdAt?.relativeDescription ?? "", nil)
        }
    }

    var body: some View {
        OptioRow(
            title: task.title ?? "Untitled",
            tone: Tone.forState(task.state),
            meta: Text.meta([
                task.repoUrl.map { Text(InsightsFormat.repoShortName($0)) },
                task.agentType.map { Text.agent($0, RunFormatting.agentLabel($0)) },
                Cost.formatIfNonZero(task.cost).map { Text($0) },
            ]),
            trailing: trailing?.0,
            trailingTone: trailing?.1
        )
    }
}
