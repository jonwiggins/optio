import SwiftUI

/// Session detail: the conversation (or the terminal) under a one-line bar.
/// Identity, cost and PRs live behind the title; Chat ⇄ Terminal is one bar
/// button. Chat and any opened terminal stay connected while the screen is
/// visible so switching doesn't reset either. Mirrors
/// `apps/web/src/app/sessions/[id]/page.tsx`.
struct SessionDetailView: View {
    let sessionId: String
    @Environment(APIClient.self) private var api
    @Environment(\.workspacePane) private var pane
    @Environment(SessionStore.self) private var store
    @State private var session: InteractiveSession?
    @State private var modelConfig: SessionModelConfig?
    @State private var prs: [SessionPr] = []
    @State private var loadAttempt = 0
    @State private var error: Error?
    @State private var actionError: Error?
    @State private var chat: SessionChatModel?
    @State private var terminal: SessionTerminalController?
    @State private var section: Section = .chat
    @State private var showPRs = false
    @State private var showSubagents = false
    @State private var confirmEnd = false
    @State private var ending = false
    @State private var showRename = false
    @State private var renameText = ""

    enum Section: Hashable { case chat, terminal }

    private var isActive: Bool { session?.state == .active }
    /// The web's title editor: members rename their own sessions (an unowned
    /// one, or any when the server runs without sign-in).
    private var canRename: Bool {
        guard let s = session, store.canCreateWork else { return false }
        guard let owner = s.userId, let me = store.user?.id else { return true }
        return owner == me
    }

    var body: some View {
        VStack(spacing: 0) {
            if let session {
                if let actionError { ErrorRow(error: actionError) }
                if isActive, let chat, let terminal {
                    switch section {
                    case .chat: SessionChatView(chat: chat, modelConfig: modelConfig, draftKey: "session:\(sessionId)")
                    case .terminal: SessionTerminalView(controller: terminal)
                    }
                } else if !isActive {
                    endedBody(session)
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else if let error {
                ErrorPage(error: error, what: "session") { loadAttempt += 1 }
            } else {
                List { SkeletonRows() }.listStyle(.plain)
            }
        }
        .background(Surface.page)
        .sessionChrome(session.map(identity)) {
            if !prs.isEmpty {
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text("Pull requests").font(.sectionHeader).foregroundStyle(AppTheme.secondaryText)
                    VStack(spacing: 0) { ForEach(prs, id: \.id) { prRow($0).padding(.horizontal, Spacing.m) } }
                        .background(Surface.card, in: Radius.smallShape)
                }
            }
        }
        .toolbar {
            if isActive {
                // Half a screen's bar has room for the title or the switch, not both.
                let compactBar = pane?.narrow == true
                if !compactBar {
                    ToolbarItem(placement: .topBarTrailing) {
                        SessionViewToggle(view: section == .chat ? .transcript : .screen) { section = $0 == .transcript ? .chat : .terminal }
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        if compactBar {
                            SessionViewToggle(view: section == .chat ? .transcript : .screen) { section = $0 == .transcript ? .chat : .terminal }
                            Divider()
                        }
                        subagentsButton
                        Button { showPRs = true } label: {
                            Label(prs.isEmpty ? "Pull requests" : "Pull requests (\(prs.count))", systemImage: "arrow.triangle.pull")
                        }
                        if let s = session, let url = URL(string: s.repoUrl) { Link(destination: url) { Label("Open repo", systemImage: "safari") } }
                        if canRename { renameButton }
                        Divider()
                        Button(role: .destructive) { confirmEnd = true } label: { Label("End session", systemImage: "stop.circle") }
                    } label: { Label("More", systemImage: "ellipsis") }
                    .accessibilityIdentifier("session-menu")
                }
            } else if session != nil {
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        subagentsButton
                        if canRename { renameButton }
                    } label: { Label("More", systemImage: "ellipsis") }
                        .accessibilityIdentifier("session-menu")
                }
            }
        }
        .alert("Rename session", isPresented: $showRename) {
            TextField("Session name", text: $renameText)
                .accessibilityIdentifier("rename-session-field")
            Button("Save") { Task { await rename(renameText) } }
            Button("Cancel", role: .cancel) {}
        }
        .subagentInspector(isPresented: $showSubagents) { SubagentInspector(sessionPath: "/api/sessions/\(sessionId)/subagents") }
        .sheet(isPresented: $showPRs) {
            NavigationStack {
                prList
                    .navigationTitle("Pull requests")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showPRs = false } } }
            }
            .presentationDetents([.medium, .large])
        }
        .confirmationDialog("End this session?", isPresented: $confirmEnd, titleVisibility: .visible) {
            Button("End session", role: .destructive) { Task { await end() } }
        } message: {
            Text("The worktree will be cleaned up. Any un-pushed commits or changes will be lost.")
        }
        .task(id: loadAttempt) {
            // Retry the entire connection, including chat and PR polling.
            error = nil
            if chat == nil { chat = SessionChatModel(sessionId: sessionId, api: api) }
            if terminal == nil { terminal = SessionTerminalController(sessionId: sessionId, api: api) }
            do {
                let result = try await api.getSession(sessionId)
                guard !Task.isCancelled else { return }
                session = result.session
                modelConfig = result.modelConfig
            } catch {
                if !Task.isCancelled { self.error = error }
                return
            }
            // A slow PR lookup must never hold up conversation replay.
            if isActive { await chat?.start() }
            repeat {
                let result = try? await api.listSessionPrs(sessionId)
                guard !Task.isCancelled else { return }
                if let result { prs = result }
                guard isActive else { return }
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            } while isActive && !Task.isCancelled
        }
        .onDisappear {
            chat?.stop()
            terminal?.stop()
        }
    }

    private var title: String {
        guard let s = session else { return "Session" }
        if let name = s.title?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        return s.branch.isEmpty ? "Session \(s.id.prefix(8))" : s.branch
    }

    private var subagentsButton: some View {
        Button { showSubagents = true } label: { Label("Subagents", systemImage: "point.3.connected.trianglepath.dotted") }
            .accessibilityIdentifier("session-subagents")
    }

    private var renameButton: some View {
        Button {
            renameText = title
            showRename = true
        } label: { Label("Rename", systemImage: "pencil") }
            .accessibilityIdentifier("session-rename")
    }

    private func rename(_ text: String) async {
        let next = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty, next != title else { return }
        guard next.count <= 200 else { actionError = RenameError.tooLong; return }
        do {
            session = try await api.renameSession(sessionId, title: next)
            actionError = nil
        } catch { actionError = error }
    }

    private enum RenameError: LocalizedError {
        case tooLong
        var errorDescription: String? { "A session name can be at most 200 characters." }
    }

    private var displayCost: Double {
        let live = chat?.costUsd ?? 0
        if live > 0 { return live }
        return session?.costUsd.flatMap(Double.init) ?? 0
    }

    private func identity(_ s: InteractiveSession) -> SessionIdentity {
        let chatState: String? = {
            guard let chat, isActive else { return nil }
            if chat.isThinking { return chat.status == .executing ? "Working" : "Thinking" }
            if chat.status == .waitingForApproval { return "Needs approval" }
            return chat.canSend ? nil : chat.status.rawValue.capitalizedFirst
        }()
        return SessionIdentity(
            title: title,
            runtime: section == .terminal ? "terminal" : "claude-code",
            status: chatState ?? (isActive ? "Open" : "Ended"),
            tone: isActive ? (chat?.status == .waitingForApproval ? .accent : .working) : .idle,
            location: s.repoUrl.replacingOccurrences(of: "https://github.com/", with: ""),
            facts: Text.meta([
                Text("started \(s.createdAt.relativeDescription)"),
                Cost.formatIfNonZero(displayCost).map { Text($0) },
                prs.isEmpty ? nil : Text("\(prs.count) PR\(prs.count == 1 ? "" : "s")"),
            ]),
            usageAgent: section == .terminal ? nil : "claude-code"
        )
    }

    private func endedBody(_ s: InteractiveSession) -> some View {
        VStack(spacing: 8) {
            EmptyState(title: "Session ended", systemImage: "terminal", message: s.endedAt.map { "Ended \($0.relativeDescription)" })
            if displayCost > 0 { Text("Cost \(Cost.format(displayCost))").font(.footnote).foregroundStyle(.secondary) }
            if !prs.isEmpty { prList.frame(maxHeight: 240) }
        }
    }

    private var prList: some View {
        List {
            if prs.isEmpty {
                Text("No PRs opened during this session yet. PR URLs printed in the terminal are picked up automatically.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(prs, id: \.id) { prRow($0) }
        }
        .listStyle(.plain)
        .refreshable { prs = (try? await api.listSessionPrs(sessionId)) ?? prs }
    }

    private func prRow(_ pr: SessionPr) -> some View {
        Link(destination: URL(string: pr.prUrl) ?? URL(string: "https://github.com")!) {
            OptioRow(
                title: "PR #\(Int(pr.prNumber))",
                tone: Tone.forState(pr.prState ?? "open") == .working ? nil : Tone.forState(pr.prState ?? "open"),
                meta: Text.meta([pr.prState, pr.prChecksStatus.map { "CI \($0)" }, pr.prReviewStatus.map { "review \($0)" }]),
                trailing: "Open ↗",
                titleLineLimit: 1,
                glyph: Brand(url: pr.prUrl) == .gitlab ? .brand(.gitlab) : .pr(PRGlyphState(pr.prState))
            )
        }
    }

    private func end() async {
        ending = true
        defer { ending = false }
        do {
            session = try await api.endSession(sessionId)
            chat?.stop()
            terminal?.stop()
            actionError = nil
        } catch {
            actionError = error
        }
    }
}

/// Transcript + composer for the session's agent chat.
struct SessionChatView: View {
    @Bindable var chat: SessionChatModel
    let modelConfig: SessionModelConfig?
    var draftKey: String? = nil

    var body: some View {
        AgentLogView(entries: chat.logEntries, foldSteps: true,
                     working: chat.isThinking, sendRevision: chat.sendRevision)
            .overlay {
                if chat.rows.isEmpty, chat.historyLoaded {
                    ContentUnavailableView("Start a conversation", systemImage: "text.bubble",
                                           description: Text("Send a message to work with the agent in this session."))
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ChatDock {
                    if let err = chat.error {
                        HStack(spacing: Spacing.s) {
                            Image(systemName: "exclamationmark.circle").foregroundStyle(StatusColor.yellow)
                            Text(err).font(.footnote).foregroundStyle(AppTheme.secondaryText)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Spacing.l + 2).padding(.vertical, 4)
                    }
                    if let proposal = chat.pendingPosts.first {
                        MotePostReviewButton(chat: chat, proposal: proposal)
                            .id(proposal.id)
                    }
                    ChatActivityView(title: chat.activityTitle,
                                     active: chat.isThinking || chat.status == .connecting || (!chat.historyLoaded && chat.status != .disconnected),
                                     symbol: chat.status == .disconnected ? "wifi.exclamationmark" :
                                        chat.status == .waitingForApproval ? "person.crop.circle" :
                                        chat.status == .error ? "exclamationmark.circle" : "checkmark.circle") {
                        if chat.isThinking {
                            Button { Task { await chat.interrupt() } } label: {
                                Label("Stop", systemImage: "stop.fill").font(.caption.weight(.semibold))
                                    .frame(minHeight: 44)
                            }
                            .disabled(chat.isInterrupting)
                            .accessibilityLabel("Stop response")
                        } else if let models = modelConfig?.availableModels, !models.isEmpty {
                            Menu {
                                ForEach(models, id: \.self) { m in
                                    Button { Task { await chat.setModel(m) } } label: {
                                        if m == (chat.model ?? modelConfig?.claudeModel) { Label(m, systemImage: "checkmark") } else { Text(m) }
                                    }
                                }
                            } label: {
                                Label(chat.model ?? modelConfig?.claudeModel ?? "model", systemImage: "cpu")
                                    .font(.caption)
                                    .lineLimit(1)
                                    .frame(minHeight: 28)
                            }
                            .disabled(!chat.canSend)
                            .accessibilityLabel("Model")
                        }
                    }
                    ChatComposer(placeholder: "Message the agent…", disabled: !chat.canSend, draftKey: draftKey) { text in
                        await chat.send(text)
                    }
                }
            }
            .background(Surface.page)
    }
}
