import SwiftUI

/// The "Work" tab: All · Reviews · Inbox · Message board, matching the web's top-level Work /
/// Reviews / Inbox entries. One title; the section switcher lives under it and
/// each section owns its own list → detail flow. The per-kind detail screens
/// (task, job run, agent, local terminal, pod session) are destinations of
/// Work rows, not sections of their own.
///
/// The tab has two shapes and one state (`WorkspaceModel`). Narrow — an
/// iPhone, a closed iPhone Duo — it is a stack: the list, and what you open
/// pushed over it. Wide — an open Duo, an iPad, a big phone on its side — the
/// list stays and what you open sits beside it, up to two at once, each a
/// half of the screen so the seam between them is the Duo's fold. Folding and
/// unfolding switches shape without changing what is open.
struct WorkHubView: View {
    enum Section: String, CaseIterable { case all, reviews, inbox, motePost }
    @State private var section: Section = .all
    @State private var path = NavigationPath()
    @State private var workspace = WorkspaceModel()
    @State private var width: CGFloat = 0
    @SceneStorage("work.workspace") private var storedWorkspace = ""
    @Environment(AppRouter.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The screen has room for columns.
    private var spacious: Bool { sizeClass == .regular && width >= WorkspaceModel.minColumn * 2 }
    /// Columns are showing: Reviews and Inbox keep the full width for their own lists.
    private var wide: Bool { spacious && section == .all }

    var body: some View {
        let layout = wide ? workspace.layout(width: width) : nil
        // Hidden, the list keeps its width and slides out: its search, filter
        // and scroll position are there when it comes back.
        let listWidth = layout.map { $0.list ?? (width >= WorkspaceModel.threeColumns ? min(360, width * 0.3) : width / 2) } ?? width
        let listHidden = layout != nil && layout?.list == nil
        // The width is measured on a view the columns can't stretch: they are
        // sized from it, and must never be what it is measured from.
        Surface.page
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .overlay(alignment: .topLeading) {
                ZStack(alignment: .topLeading) {
                    hub
                        .frame(width: width > 0 ? listWidth : nil)
                        .offset(x: listHidden ? -listWidth : 0)
                        .accessibilityHidden(listHidden)
                        .allowsHitTesting(!listHidden)
                    if let layout {
                        columns(layout)
                            .padding(.leading, layout.list ?? 0)
                            .transition(.opacity)
                    }
                }
            }
            .clipped()
            .ignoresSafeArea()
        .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: layout)
        .onChange(of: spacious) { _, now in reshape(spacious: now) }
        .onChange(of: path.count) { old, now in
            // Back to the list on a narrow screen: what was open is closed.
            if !spacious, now == 0, old > 0, let focused = workspace.focused { workspace.close(focused.id) }
        }
        .onChange(of: workspace.stored) { _, now in storedWorkspace = now }
        .onAppear {
            #if DEBUG
            // UI tests start from the list, whatever the last run left open.
            if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--optio-ui-test-server=") }) { return }
            #endif
            // A scene that comes back wide shows what it had open.
            if spacious { workspace.restore(storedWorkspace) }
        }
    }

    // MARK: The list (and, narrow, everything pushed over it)

    private var hub: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                HubSwitcher(options: [(Section.all, "All"), (.reviews, "Reviews"), (.inbox, "Inbox"), (.motePost, "Message board")], selection: $section)
                Group {
                    switch section {
                    case .all:
                        WorkListView(
                            workspace: wide ? workspace : nil,
                            canSplit: workspace.fitsTwoPanes(width: width),
                            onOpen: { open($0) },
                            onOpenBeside: { openBeside($0) }
                        )
                    case .reviews: ReviewsListView()
                    case .inbox: IssuesListView()
                    case .motePost: MotePostView()
                    }
                }
                .id(section)
            }
            // A rail beside two panes has no room for the title between its
            // bar's buttons (it drew as "…"): the tab bar already says Work.
            .navigationTitle(wide && width >= WorkspaceModel.threeColumns && min(360, width * 0.3) < 330 ? "" : "Work")
            .navigationBarTitleDisplayMode(.inline)
            .background(Surface.page)
            .hubChrome()
            .serverSwitcherToolbar()
            .toolbar {
                ToolbarItem(placement: .primaryAction) { AskOptioButton() }
                if wide, !workspace.panes.isEmpty {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { workspace.listShown = false } label: { Label("Hide list", systemImage: "sidebar.left") }
                            .accessibilityIdentifier("workspace-hide-list")
                    }
                }
            }
            .navigationDestination(for: WorkDestination.self) { destination in
                WorkDestinationView(destination: destination)
                    // What a narrow screen is showing is what a wide one opens with.
                    .onAppear { if !spacious { workspace.open(destination) } }
            }
            .navigationDestination(for: AppRouter.PendingDetail.self) { detail in
                WorkDestinationView(destination: detail.destination, compose: detail.compose)
                    .onAppear { if !spacious { workspace.open(detail.destination) } }
            }
            .onAppear(perform: consumeRoute)
            .onChange(of: router.pendingSection) { _, _ in consumeRoute() }
            .onChange(of: router.pendingDetail) { _, _ in consumeRoute() }
            .onChange(of: router.createdWork) { _, _ in consumeCreated() }
            .toast(router.createdToast, tone: .success) { router.createdToast = nil }
        }
    }

    // MARK: The panes beside it

    @ViewBuilder
    private func columns(_ layout: WorkspaceModel.Layout) -> some View {
        HStack(spacing: 0) {
            if layout.placeholder {
                seam
                WorkspacePlaceholder()
            }
            // A pane can move from right to left when its neighbour closes.
            // Keep its NavigationStack and session connection alive across that move.
            let visible = layout.panes.compactMap { workspace.panes.indices.contains($0) ? workspace.panes[$0] : nil }
            ForEach(visible) { pane in
                let hasSeam = pane.id != visible.first?.id || layout.list != nil
                if hasSeam { seam }
                WorkspacePaneView(
                    pane: pane,
                    workspace: workspace,
                    paired: visible.count > 1,
                    narrow: layout.paneWidth < 440,
                    showsListToggle: !hasSeam
                )
                .frame(width: max(layout.paneWidth - (hasSeam ? 0.5 : 0), 0))
            }
        }
    }

    /// Where two columns meet. Two equal columns meet at the middle of the
    /// screen, which on an open Duo is its fold.
    private var seam: some View {
        Surface.border.frame(width: 0.5).ignoresSafeArea()
    }

    private func open(_ destination: WorkDestination, compose: Bool = false) {
        workspace.open(destination, compose: compose)
        // With room for two columns the list was brought out over a pair of
        // panes: the choice made, it goes away again.
        if width < WorkspaceModel.threeColumns, workspace.panes.count > 1 { workspace.listShown = false }
    }

    private func openBeside(_ destination: WorkDestination) {
        workspace.openBeside(destination)
        if width < WorkspaceModel.threeColumns { workspace.listShown = false }
    }

    /// Unfolded or folded (or rotated, or resized): same things open, other shape.
    private func reshape(spacious: Bool) {
        if spacious {
            // The focused pane shows what the stack was showing.
            if path.count > 0 { path = NavigationPath() }
        } else if section == .all, let focused = workspace.focused {
            path = NavigationPath([focused.destination])
        }
    }

    /// The New work form just made something: show it.
    private func consumeCreated() {
        guard let destination = router.createdWork else { return }
        router.createdWork = nil
        if wide { open(destination) } else { path.append(destination) }
    }

    /// Cross-tab deep link from `AppRouter.open(_:)`.
    private func consumeRoute() {
        guard let pending = router.pendingSection else { return }
        let mapped: Section? = switch pending {
        case .work: .all
        case .reviews: .reviews
        case .inbox: .inbox
        case .motePost: .motePost
        default: nil
        }
        guard let mapped else { return }
        if pending == .motePost { path = NavigationPath() }
        section = mapped
        if pending == .work, router.pendingWorkView != nil {
            // A counter opens the list even when a detail or two panes were left open.
            if spacious { workspace.listShown = true }
            else { path = NavigationPath() }
        }
        router.pendingSection = nil
        consumeDetail()
        consumeCreated()
    }

    /// `optio://tasks/<id>`, `optio://local/<id>?compose=1`, `optio://agents/<id>?compose=1`,
    /// `optio://sessions/<id>` (widgets, Live Activity, notifications): land on the
    /// detail in one hop — the focused pane, or the stack replaced by it.
    private func consumeDetail() {
        guard let detail = router.pendingDetail else { return }
        router.pendingDetail = nil
        if wide {
            open(detail.destination, compose: detail.compose)
        } else {
            path = NavigationPath([detail])
        }
    }
}
