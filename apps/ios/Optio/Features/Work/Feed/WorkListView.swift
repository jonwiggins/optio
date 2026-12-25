import SwiftUI

/// The one list (`apps/web/src/app/sessions/page.tsx`). Every kind of work — PR
/// tasks, jobs, automations, terminals, pod sessions, persistent agents — as rows
/// with the same five attributes. Views are saved filters; the default is what's
/// alive right now. Lives inside the Work tab's `NavigationStack`.
struct WorkListView: View {
    @Environment(APIClient.self) private var api
    @Environment(AppRouter.self) private var router
    @Environment(SessionStore.self) private var session
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var model: WorkFeedModel?
    @State private var view: WorkView = .active
    @State private var query = ""
    @State private var focus: WorkFocus?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showNew = false
    /// Set when this list sits beside the panes of the wide workspace: a row
    /// opens in a pane instead of pushing a screen.
    var workspace: WorkspaceModel? = nil
    /// The workspace has room for a second pane beside the first.
    var canSplit = false
    var onOpen: (WorkDestination) -> Void = { _ in }
    var onOpenBeside: (WorkDestination) -> Void = { _ in }

    var body: some View {
        Group {
            if let model {
                content(model)
            } else {
                List { SkeletonRows() }.listStyle(.plain)
            }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search name, place, agent…")
        .toolbar {
            // Viewers are read-only: no "+" (Android hides it too).
            if session.canCreateWork {
                ToolbarItem(placement: .primaryAction) {
                    Button { showNew = true } label: { Label("New work", systemImage: "plus") }
                }
            }
        }
        .sheet(isPresented: $showNew) { NewWorkSheet() }
        .task {
            if model == nil { model = WorkFeedModel(api: api) }
            consumeView()
            model?.start()
        }
        .onAppear { model?.start() }
        .onDisappear { model?.stop() }
        .onChange(of: router.pendingWorkView) { _, _ in consumeView() }
        .onChange(of: router.pendingNewWork) { _, _ in consumeView() }
        .onReceive(NotificationCenter.default.publisher(for: .optioSessionCreated)) { _ in Task { await model?.refresh() } }
    }

    /// `optio://section/sessions?view=recurring` and the Overview tiles land on a view;
    /// `optio://sessions/new` (the New session control) opens the sheet.
    private func consumeView() {
        if let pending = router.pendingWorkView {
            router.pendingWorkView = nil
            view = pending
            focus = router.pendingWorkFocus
            router.pendingWorkFocus = nil
            query = ""
        }
        if router.pendingNewWork {
            router.pendingNewWork = false
            // `optio://work/new` from a widget or control: a viewer lands on the list.
            if session.canCreateWork { showNew = true }
        }
    }

    @ViewBuilder
    private func content(_ model: WorkFeedModel) -> some View {
        let visible = model.rows(in: view, query: query).filter { focus?.includes($0) ?? true }
        let counts = model.counts
        List {
            Section {
                ChipPicker(options: WorkView.allCases.map { ($0, "\($0.label) \(model.count(in: $0))") }, selection: Binding(get: { view }, set: { view = $0; focus = nil }), horizontalPadding: 0)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Spacing.s), count: typeSize.isAccessibilitySize ? 1 : 3), spacing: Spacing.s) {
                    focusTile("Needs you", count: counts.needsYou, status: .needsYou, tone: .accent)
                    focusTile("Running", count: counts.running, status: .running, tone: .working)
                    focusTile("Waiting", count: counts.waiting, status: .waiting, tone: .success)
                }
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: Spacing.xs, trailing: 0))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }

            WorkRefreshNotice(model: model)

            if model.loading, model.rows.isEmpty {
                SkeletonRows()
            } else if visible.isEmpty, model.error == nil {
                EmptyState(
                    title: !query.isEmpty || focus != nil ? "No matching work" : view == .active ? "You’re all caught up" : "Nothing here yet",
                    systemImage: "terminal",
                    message: !query.isEmpty || focus != nil ? "Try another view or clear your filters." : view == .active
                        ? "Running, queued, and waiting work shows up here. Recurring work lives under its own view until it fires."
                        : "Start something — a PR, a chat on your machine, a schedule, or a persistent agent.",
                    actionTitle: !query.isEmpty || focus != nil ? "Clear filters" : session.canCreateWork ? "New work" : nil,
                    action: { if !query.isEmpty || focus != nil { query = ""; focus = nil } else { showNew = true } }
                )
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            } else {
                // The list is a way to get around, not the place to read about
                // each row: slim rows in one group, beside the panes or pushed.
                Section {
                    if let workspace {
                        ForEach(visible) { row in paneRow(row, workspace: workspace) }
                    } else {
                        ForEach(visible) { row in
                            NavigationLink(value: row.destination) { WorkRowCompactView(row: row) }
                                .id(row.key)
                                .listRowInsets(EdgeInsets(top: 6, leading: Spacing.m, bottom: 6, trailing: Spacing.m))
                                .listRowBackground(Surface.card)
                                .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] + 38 }
                                .swipeActions(edge: .leading, allowsFullSwipe: true) { pinAction(row) }
                                .contextMenu { pinAction(row) }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(Spacing.m)
        .contentMargins(.top, 0, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .background(Surface.page)
        .animation(reduceMotion ? nil : .snappy, value: view)
        .animation(reduceMotion ? nil : .snappy, value: focus)
        .sensoryFeedback(.selection, trigger: focus)
        .refreshable { await model.refresh() }
        .errorToast(Binding(get: { model.pinError }, set: { model.pinError = $0 }))
    }

    /// A row of the workspace's list: a tap shows it in the focused pane, and
    /// once something is open the button at its edge opens it beside that.
    @ViewBuilder private func paneRow(_ row: WorkRow, workspace: WorkspaceModel) -> some View {
        let open = workspace.isOpen(row.destination)
        let focused = workspace.focused?.destination == row.destination
        let offersBeside = canSplit && !open && !workspace.panes.isEmpty
        // Include the age and list insets in the same hit target as the title.
        // Only the split control should intercept a tap on this row.
        Button { onOpen(row.destination) } label: {
            HStack(spacing: Spacing.xs) {
                WorkRowCompactView(row: row, showsAge: false)
                // Keep the same space for the age even when a split is offered.
                Group {
                    if let last = row.lastActivity?.isoDate {
                        Text(WorkRowCompactView.age(since: last))
                            .font(.caption2)
                            .foregroundStyle(AppTheme.mutedText)
                            .monospacedDigit()
                            .fixedSize()
                            .accessibilityHidden(true)
                    }
                }
                .frame(width: 32, alignment: .trailing)
                .frame(maxHeight: .infinity, alignment: .top)
                .padding(.top, 3)
            }
            .padding(.horizontal, Spacing.m)
            .padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottomTrailing) {
            if offersBeside {
                Button { onOpenBeside(row.destination) } label: {
                    Image(systemName: "rectangle.split.2x1")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText)
                        .frame(width: 36, height: 26, alignment: .bottomTrailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Open beside")
                .accessibilityIdentifier("work-row-open-beside")
                .padding(.trailing, Spacing.m)
                .padding(.bottom, 6)
            }
        }
        .id(row.key)
        .listRowInsets(EdgeInsets())
        .listRowBackground(
            ZStack(alignment: .leading) {
                open ? AppTheme.accent.opacity(focused ? 0.12 : 0.06) : Surface.card
                if focused { AppTheme.accent.frame(width: 3) }
            }
        )
        .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] + 38 }
        .accessibilityAddTraits(open ? .isSelected : [])
        .swipeActions(edge: .leading, allowsFullSwipe: true) { pinAction(row) }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if offersBeside { besideAction(row) }
        }
        .contextMenu {
            if offersBeside { besideAction(row) }
            pinAction(row)
        }
    }

    private func besideAction(_ row: WorkRow) -> some View {
        Button { onOpenBeside(row.destination) } label: { Label("Open beside", systemImage: "rectangle.split.2x1") }
            .tint(AppTheme.accent)
    }

    /// Pin / Unpin, for Local sessions only: pinned ones sit at the top of their
    /// rank until unpinned (the web's thumbtack on a session card).
    @ViewBuilder private func pinAction(_ row: WorkRow) -> some View {
        if row.source == .localTerminal {
            Button {
                Task { await model?.togglePin(row) }
            } label: {
                Label(row.pinned ? "Unpin" : "Pin", systemImage: row.pinned ? "pin.slash" : "pin.fill")
            }
            .tint(Color.accentColor)
            .accessibilityIdentifier(row.pinned ? "work-row-unpin" : "work-row-pin")
        }
    }

    private var focusLayout: AnyLayout {
        typeSize.isAccessibilitySize
            ? AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Spacing.s))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
    }

    private func focusTile(_ label: String, count: Int, status: WorkFocus, tone: Tone) -> some View {
        let selected = focus == status
        return Button {
            view = .active
            focus = selected ? nil : status
        } label: {
            focusLayout {
                HStack(spacing: Spacing.xs) {
                    Text("\(count)")
                        .font(.system(.title2, design: .rounded).weight(.semibold).monospacedDigit())
                        .contentTransition(.numericText())
                        .animation(reduceMotion ? nil : .snappy, value: count)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                    if !typeSize.isAccessibilitySize {
                        Spacer(minLength: 0)
                        Image(systemName: selected ? "xmark.circle.fill" : status.symbol)
                            .font(.footnote.weight(.medium))
                            .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
                    }
                }
                .foregroundStyle(selected ? AnyShapeStyle(AppTheme.accent) : count > 0 ? tone.textStyle : AnyShapeStyle(AppTheme.secondaryText))
                Text(label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(AppTheme.secondaryText)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    .minimumScaleFactor(0.8)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Spacing.m)
            .background(selected ? AppTheme.accent.opacity(0.08) : Surface.card, in: Radius.metricShape)
            .overlay { Radius.metricShape.strokeBorder(selected ? AppTheme.accent : Surface.border, lineWidth: 1) }
            .contentShape(Radius.metricShape)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(label): \(count)")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityHint(selected ? "Clear filter" : "Filter active work")
    }
}

/// Shared by the Work list, Overview and Machines. A partial feed is still
/// usable, but its totals may include older data or omit some rows.
struct WorkRefreshNotice: View {
    let model: WorkFeedModel

    @ViewBuilder var body: some View {
        if let error = model.error {
            if model.missing.isEmpty {
                ErrorRow(error: error, what: "work") { Task { await model.refresh() } }
            } else {
                let cause = ErrorText.present(error)
                ErrorNotice(.init(
                    title: "Couldn’t refresh " + model.missing.formatted(),
                    detail: cause?.retryable == true ? "Some work may be out of date." : cause?.sentence,
                    symbol: cause?.symbol ?? "arrow.triangle.2.circlepath",
                    retryable: cause?.retryable == true
                )) { Task { await model.refresh() } }
            }
        }
    }
}
