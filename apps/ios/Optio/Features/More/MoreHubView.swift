import SwiftUI

/// The "More" tab: the web sidebar's Admin group plus Settings and the account
/// card (the Library group has its own tab). Each row pushes its own screen;
/// creation flows are sheets.
struct MoreHubView: View {
    @Environment(AppRouter.self) private var router
    @State private var insightPath: [AppRouter.Section] = []
    @Environment(APIClient.self) private var api
    @Environment(SessionStore.self) private var session
    @State private var context = MoreContext()
    @State private var showWorkspaceSwitcher = false
    @State private var showSignOutConfirm = false
    @State private var currentWorkspaceName: String?

    var body: some View {
        NavigationStack(path: $insightPath) {
            List {
                Section { accountCard }
                Section { AskOptioButton() }
                Section("Insights") {
                    NavigationLink("Analytics", value: AppRouter.Section.analytics)
                    NavigationLink("Costs", value: AppRouter.Section.costs)
                    NavigationLink("Activity", value: AppRouter.Section.activity)
                    NavigationLink("Cluster", value: AppRouter.Section.cluster)
                }
                Section {
                    NavigationLink { SecretsView() } label: {
                        Label("Secrets", systemImage: "key")
                    }
                    NavigationLink { WebhooksListView() } label: {
                        Label("Webhooks", systemImage: "arrow.up.right.square")
                    }
                    NavigationLink { WorkspaceSettingsView() } label: {
                        Label("Workspace", systemImage: "building.2")
                    }
                    NavigationLink { SettingsView() } label: {
                        Label("Settings", systemImage: "gearshape")
                    }
                } header: {
                    SectionHeader(title: "Admin").textCase(nil)
                }

                Section {
                    NavigationLink { ServersView() } label: {
                        HStack {
                            Label("Servers", systemImage: "laptopcomputer.and.iphone")
                            Spacer()
                            if let active = session.activeServer {
                                HStack(spacing: 6) {
                                    ServerDot(color: active.color)
                                    Text(session.hasMultipleServers ? "\(active.shortName) · \(session.servers.count)" : active.shortName)
                                }
                                .foregroundStyle(.secondary)
                                .lineLimit(2).multilineTextAlignment(.trailing)
                            }
                        }
                    }
                    Button {
                        showWorkspaceSwitcher = true
                    } label: {
                        HStack {
                            Label("Workspace", systemImage: "arrow.left.arrow.right")
                            Spacer()
                            Text(currentWorkspaceName ?? "Default")
                                .foregroundStyle(.secondary)
                                .lineLimit(2).multilineTextAlignment(.trailing)
                        }
                    }
                    .foregroundStyle(.primary)
                    Button(role: .destructive) {
                        showSignOutConfirm = true
                    } label: {
                        Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right")
                    }
                } header: {
                    SectionHeader(title: "Account").textCase(nil)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Surface.page)
            .symbolRenderingMode(.hierarchical)
            .navigationTitle("More")
            .navigationDestination(for: AppRouter.Section.self) { section in
                switch section {
                case .analytics: AnalyticsView().navigationTitle("Analytics")
                case .costs: CostsView().navigationTitle("Costs")
                case .activity: ActivityView().navigationTitle("Activity")
                case .cluster: ClusterView().navigationTitle("Cluster")
                default: EmptyView()
                }
            }
            .onAppear(perform: consumeInsightRoute)
            .onChange(of: router.pendingSection) { _, _ in consumeInsightRoute() }
            .hubChrome()
            .serverSwitcherToolbar()
            .environment(context)
            .task { await refresh() }
            .refreshable { await refresh() }
            .sheet(isPresented: $showWorkspaceSwitcher) {
                WorkspaceSwitcherSheet { await refresh() }
                    .environment(context)
            }
            .confirmationDialog(session.hasMultipleServers ? "Sign out of \(session.activeServer?.name ?? "this server")?" : "Sign out of Optio?", isPresented: $showSignOutConfirm, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) { session.signOut() }
            } message: {
                Text(session.hasMultipleServers
                     ? "Its access token is removed from this phone; the app switches to your next server."
                     : "Your access token will be removed from this device.")
            }
        }
        // On the stack itself, not the List: pushed destinations (Settings, Repos, …)
        // inherit the stack's environment, not the List's. Missing it crashes on push.
        .environment(context)
    }

    private func consumeInsightRoute() {
        guard let section = router.pendingSection,
              [.analytics, .costs, .activity, .cluster].contains(section) else { return }
        insightPath = [section]
        router.pendingSection = nil
    }

    private var accountCard: some View {
        HStack(spacing: 12) {
            avatar
            VStack(alignment: .leading, spacing: 2) {
                Text(context.displayName ?? session.user?.displayName ?? "Signed in")
                    .font(.headline)
                if let email = context.email ?? session.user?.email {
                    Text(email).font(.footnote).foregroundStyle(.secondary)
                }
                HStack(spacing: 6) {
                    if let role = context.role {
                        StatusBadge(text: role, tone: .working)
                    }
                    if let host = session.serverURL?.host() {
                        Text(host).font(.caption2).foregroundStyle(.tertiary).lineLimit(2)
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var avatar: some View {
        if let raw = session.user?.avatarUrl, let url = URL(string: raw) {
            AsyncImage(url: url) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                Circle().fill(.fill.tertiary)
            }
            .frame(width: 44, height: 44)
            .clipShape(Circle())
        } else {
            Image(systemName: "person.crop.circle.fill")
                .resizable()
                .frame(width: 44, height: 44)
                .foregroundStyle(.secondary)
        }
    }

    private func refresh() async {
        await context.refresh(api: api, session: session)
        if let wsId = context.workspaceId, let ws = try? await api.getWorkspace(wsId) {
            currentWorkspaceName = ws.workspace.name
        } else if let first = try? await api.listWorkspaces().first {
            currentWorkspaceName = first.name
        }
    }
}
