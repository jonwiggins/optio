import OSLog
import SwiftUI

/// Top-level navigation. Mirrors the web sidebar groups:
/// Overview · Work (Sessions/Reviews/Inbox) · Optio Agent
/// · Library (Prompts/Repos/Machines/Connections) · More (Insights + Admin + Settings + Account).
struct MainTabView: View {
    @Environment(SessionStore.self) private var session
    @State private var router = AppRouter()
    @State private var assistant = OptioAssistantWorkspace()
    private static let log = Logger(subsystem: "dev.optio.ios", category: "router")

    @Environment(\.horizontalSizeClass) private var sizeClass

    /// iPadOS floats the tab bar over the top of the content, along the same
    /// line as the navigation bars — where Work's side-by-side columns each
    /// have one. On an iPad the bar goes to the bottom instead (a tab view
    /// puts it there at compact width), as it is on an iPhone and an open
    /// iPhone Duo; the tabs themselves still see the real width (`page`).
    private var barAtBottom: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    private func page<V: View>(_ content: V) -> some View {
        content.environment(\.horizontalSizeClass, sizeClass)
    }

    var body: some View {
        tabs
            .environment(\.horizontalSizeClass, barAtBottom ? .compact : sizeClass)
            .tint(AppTheme.accent)
            .environment(router)
            .onOpenURL { url in handle(url: url) }
            .onReceive(NotificationCenter.default.publisher(for: .optioOpenURL)) { note in if let url = note.object as? URL { handle(url: url) } }
            .onAppear {
                applyDevSection()
                // A link that arrived mid-switch (or before sign-in) is re-posted now that
                // the shell for the right server is on screen.
                NotificationHandler.shared.flushPendingURL()
            }
    }

    /// `optio://…?server=<id>` targets a specific paired server: switch first, then let
    /// the rebuilt shell route the link. Links without a hint route on the active server.
    private func handle(url: URL) {
        Self.log.notice("deep link \(url.absoluteString, privacy: .public) active=\(session.activeServer?.id ?? "-", privacy: .public) servers=\(session.servers.map(\.id).joined(separator: ","), privacy: .public)")
        if let target = DeepLink.serverId(in: url), target != session.activeServer?.id,
           session.servers.contains(where: { $0.id == target }) {
            NotificationHandler.shared.stash(url: url)
            Task { await session.switchTo(target) }
            return
        }
        router.handle(url: url)
    }

    @ViewBuilder
    private var tabs: some View {
        if #available(iOS 26, *) {
            TabView(selection: $router.selectedTab) {
                Tab("Overview", systemImage: "square.grid.2x2", value: AppRouter.Tab.overview) { page(OverviewView()) }
                Tab("Work", systemImage: "terminal", value: AppRouter.Tab.work) { page(WorkHubView()) }
                Tab("Optio Agent", systemImage: "sparkles", value: AppRouter.Tab.assistant) { page(OptioAssistantView(workspace: assistant)) }
                Tab("Library", systemImage: "books.vertical", value: AppRouter.Tab.library) { page(LibraryHubView()) }
                Tab("More", systemImage: "ellipsis", value: AppRouter.Tab.more) { page(MoreHubView()) }
            }
            .tabBarMinimizeBehavior(.onScrollDown)
        } else if #available(iOS 18, *) {
            TabView(selection: $router.selectedTab) {
                Tab("Overview", systemImage: "square.grid.2x2", value: AppRouter.Tab.overview) { page(OverviewView()) }
                Tab("Work", systemImage: "terminal", value: AppRouter.Tab.work) { page(WorkHubView()) }
                Tab("Optio Agent", systemImage: "sparkles", value: AppRouter.Tab.assistant) { page(OptioAssistantView(workspace: assistant)) }
                Tab("Library", systemImage: "books.vertical", value: AppRouter.Tab.library) { page(LibraryHubView()) }
                Tab("More", systemImage: "ellipsis", value: AppRouter.Tab.more) { page(MoreHubView()) }
            }
        } else {
            TabView(selection: $router.selectedTab) {
                page(OverviewView()).tabItem { Label("Overview", systemImage: "square.grid.2x2") }.tag(AppRouter.Tab.overview)
                page(WorkHubView()).tabItem { Label("Work", systemImage: "terminal") }.tag(AppRouter.Tab.work)
                page(OptioAssistantView(workspace: assistant)).tabItem { Label("Optio Agent", systemImage: "sparkles") }.tag(AppRouter.Tab.assistant)
                page(LibraryHubView()).tabItem { Label("Library", systemImage: "books.vertical") }.tag(AppRouter.Tab.library)
                page(MoreHubView()).tabItem { Label("More", systemImage: "ellipsis") }.tag(AppRouter.Tab.more)
            }
        }
    }

    #if DEBUG
    @MainActor private static var devURLDelivered = false
    #endif

    /// DEBUG: `SIMCTL_CHILD_OPTIO_DEV_SECTION=local xcrun simctl launch booted dev.optio.ios`
    /// opens the app on a given section so screens can be screenshotted from the CLI.
    private func applyDevSection() {
        #if DEBUG
        // `OPTIO_DEV_OPEN_URL=optio://section/tasks?server=dev-server_2` delivers a deep link
        // ~2 s after launch, without the system "Open in Optio?" prompt `simctl openurl` shows.
        if let raw = ProcessInfo.processInfo.environment["OPTIO_DEV_OPEN_URL"], let url = URL(string: raw), !Self.devURLDelivered {
            Self.devURLDelivered = true
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2))
                NotificationHandler.shared.deliver(url: url)
            }
        }
        guard let raw = ProcessInfo.processInfo.environment["OPTIO_DEV_SECTION"] else { return }
        // Section names are the deep-link names, legacy ones included (`tasks` → Sessions › All).
        if let (section, view) = AppRouter.section(named: raw) { router.open(section, view: view) } else if raw == "more" { router.selectedTab = .more }
        #endif
    }
}

/// Section switcher for a hub tab: readable scrolling tabs pinned under
/// the tab's large title. The title is the tab's name; child lists never
/// restate the section name. (A bottom-bar placement renders behind the iOS 26
/// floating tab bar, so this stays in the content column.)
struct HubSwitcher<T: Hashable>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var underline
    let options: [(T, String)]
    @Binding var selection: T

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Spacing.xl) {
                    ForEach(options, id: \.0) { value, label in
                        Button {
                            withAnimation(reduceMotion ? nil : .snappy) { selection = value }
                        } label: {
                            Text(label)
                                .font(.subheadline.weight(selection == value ? .semibold : .regular))
                                .foregroundStyle(selection == value ? Color.primary : Color.secondary)
                                .padding(.horizontal, Spacing.xs)
                                .frame(minHeight: 44)
                                .overlay(alignment: .bottom) {
                                    if selection == value {
                                        Capsule().fill(AppTheme.accent).frame(height: 3)
                                            .matchedGeometryEffect(id: "selection", in: underline)
                                    }
                                }
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selection == value ? .isSelected : [])
                        .id(value)
                    }
                }
                .padding(.horizontal, Spacing.l)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .onChange(of: selection) { _, value in
                withAnimation(reduceMotion ? nil : .snappy) { proxy.scrollTo(value, anchor: .center) }
            }
        }
        .overlay(alignment: .bottom) { Surface.border.frame(height: 0.5) }
        .padding(.bottom, Spacing.s)
        .sensoryFeedback(.selection, trigger: selection)
    }
}

extension View {
    /// Hub chrome: black-and-white toolbar controls (purple stays for needs-you and the selected tab).
    func hubChrome() -> some View {
        tint(.primary)
    }
}
