import Combine
import SwiftUI
import SwiftTerm

/// Focus view for one local terminal (`/local/:id`): header with state and
/// attention, then one of two faces — **Chat** (the agent's conversation,
/// reflowed for the phone, with a composer) or the **Terminal** (the SwiftTerm
/// viewer fed by the stream WS, with an extra-keys bar).
///
/// The stream WS stays connected on both faces: its status / exit / attention
/// frames drive the header either way. Only the Terminal face mounts SwiftTerm,
/// and even then the PTY is never resized until this phone claims the grid.
struct LocalTerminalScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    let terminalId: String
    var hosts: [LocalHost] = []
    /// Deep link `?compose=1` (Live Activity "Reply…"): raise the composer once loaded.
    var focusComposer = false

    @Environment(APIClient.self) private var api
    @Environment(\.dismiss) private var dismiss
    @Environment(\.workspacePane) private var pane
    @State private var terminal: LocalTerminal?
    @State private var loadError: Error?
    @State private var actionError: String?
    @State private var busy = false
    @State private var confirmKill = false
    @State private var confirmDelete = false
    @State private var showSubagents = false
    @State private var showSendText = false
    @State private var sendText = ""
    @State private var showRename = false
    @State private var renameText = ""
    /// The terminal a Resume opened (or the unfinished resume it found): pushed.
    @State private var resumedId: String?
    @State private var stream: LocalTerminalStream?
    @State private var transcript: LocalTranscriptModel?
    /// An explicit Chat ⇄ Terminal choice; remembered for this screen's lifetime.
    @State private var viewChoice: LocalSessionView?

    var body: some View {
        Group {
            if let terminal {
                content(terminal)
            } else if let loadError {
                ErrorPage(error: loadError, what: "terminal") { Task { await load() } }
            } else {
                Surface.page.ignoresSafeArea()
            }
        }
        .sessionChrome(terminal.map(identity)) {
            if let terminal { details(terminal) }
        }
        .toolbar { toolbar }
        .subagentInspector(isPresented: $showSubagents) { SubagentInspector(sessionPath: "/api/local/terminals/\(terminalId)/subagents") }
        .task {
            await load()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                await load(quiet: true)
            }
        }
        // Returning from a pushed screen keeps the terminal ID but needs fresh
        // connections after onDisappear tore them down.
        .task(id: terminal?.id) {
            guard terminal != nil, !Task.isCancelled else { return }
            startStream()
            startTranscript()
        }
        // Remount the stream on leaving `pending` — it only attaches to a terminal
        // that is already launching/running when it connects.
        .onChange(of: terminal?.state == .pending) { was, isPending in
            if was, !isPending { startStream() }
        }
        .onChange(of: terminal.map(LocalPresentation.isDead)) { _, dead in
            if let dead { transcript?.setLive(!dead) }
        }
        .onDisappear {
            stream?.disconnect(); stream = nil
            transcript?.stop(); transcript = nil
        }
        .confirmationDialog("Kill this terminal's process?", isPresented: $confirmKill, titleVisibility: .visible) {
            Button("Kill (SIGTERM)", role: .destructive) { Task { await kill(nil) } }
            Button("Force kill (SIGKILL)", role: .destructive) { Task { await kill("SIGKILL") } }
        }
        .confirmationDialog("Delete terminal \"\(terminal?.title ?? "")\"?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { Task { await deleteTerminal() } }
        }
        .alert("Rename session", isPresented: $showRename) {
            TextField("Session name", text: $renameText)
                .accessibilityIdentifier("rename-session-field")
            Button("Save") { Task { await rename(renameText) } }
            Button("Cancel", role: .cancel) {}
        }
        .navigationDestination(item: $resumedId) { id in
            LocalTerminalScreen(terminalId: id, hosts: hosts)
        }
        .alert("Send text", isPresented: $showSendText) {
            TextField("Text to write to stdin", text: $sendText)
            Button("Send") { Task { await sendViaRest(sendText) } }
            Button("Send + Enter") { Task { await sendViaRest(sendText + "\r") } }
            Button("Cancel", role: .cancel) { sendText = "" }
        } message: {
            Text("REST fallback (POST /input) — useful when the stream is disconnected.")
        }
        .errorToast($actionError)
    }

    /// Every item is a `Label` (icon and title): a bar that the system stands
    /// on its side — an iPhone Duo's — shows icons, and menus show titles.
    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if let terminal {
            let face = LocalSessionViewRule.canShowChat(terminal, hasTranscript: hasTranscript) ? resolvedView : nil
            // Half a screen's bar has room for the title or the switch, not both.
            let compactBar = pane?.narrow == true
            if let face, !compactBar {
                ToolbarItem(placement: .topBarTrailing) {
                    SessionViewToggle(view: face) { viewChoice = $0 }
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button { showSubagents = true } label: { Label("Subagents", systemImage: "point.3.connected.trianglepath.dotted") }
                    if let face, compactBar {
                        SessionViewToggle(view: face) { viewChoice = $0 }
                        Divider()
                    }
                    if LocalPresentation.canStart(terminal) {
                        Button { Task { await start() } } label: { Label("Start", systemImage: "play.fill") }
                    }
                    if LocalPresentation.isQueued(terminal) {
                        Button { Task { await start(now: true) } } label: { Label("Start now", systemImage: "play.fill") }
                        if terminal.queuePosition != 1 {
                            Button { Task { await moveToFront() } } label: { Label("Move to front", systemImage: "chevron.up.2") }
                        }
                    }
                    if LocalPresentation.canResume(terminal) {
                        Button { Task { await resume() } } label: { Label("Resume chat", systemImage: "arrow.counterclockwise") }
                            .accessibilityIdentifier("session-resume")
                    }
                    Button {
                        renameText = terminal.title
                        showRename = true
                    } label: { Label("Rename", systemImage: "pencil") }
                        .accessibilityIdentifier("session-rename")
                    if LocalPresentation.canKill(terminal) {
                        Button(role: .destructive) { confirmKill = true } label: { Label("Kill", systemImage: "xmark.circle") }
                    }
                    if LocalPresentation.canDelete(terminal) {
                        Button(role: .destructive) { confirmDelete = true } label: { Label("Delete", systemImage: "trash") }
                    }
                    if terminal.state == .running {
                        Button { showSendText = true } label: { Label("Send text (REST)", systemImage: "text.cursor") }
                    }
                    Divider()
                    if let url = URL(string: terminal.ticketUrl ?? ""), terminal.ticketUrl != nil {
                        Link(destination: url) { Label { Text("Open ticket") } icon: { Glyph.trigger("ticket", source: terminal.ticketSource).image() } }
                    }
                    ForEach(terminal.links, id: \.url) { link in
                        if let url = URL(string: link.url) {
                            Link(destination: url) { Label { Text(link.label) } icon: { WorkLinkBadges.glyph(link).image() } }
                        }
                    }
                } label: {
                    if busy { ProgressView() } else { Label("More", systemImage: "ellipsis") }
                }
                .accessibilityIdentifier("session-menu")
            }
        }
    }

    // MARK: Faces

    private var hasTranscript: Bool { transcript?.hasEntries ?? false }

    private var resolvedView: LocalSessionView? {
        LocalSessionViewRule.resolve(
            choice: viewChoice,
            hasTranscript: hasTranscript,
            // A finished session's machine may still be reading its conversation off disk.
            loaded: (transcript?.loaded ?? false) && !(transcript?.readingConversation ?? false)
        )
    }

    @ViewBuilder
    private func content(_ terminal: LocalTerminal) -> some View {
        let view = resolvedView
        VStack(spacing: 0) {
            notice(terminal)
            switch view {
            case nil:
                ZStack {
                    Surface.page
                    ProgressView().tint(.secondary)
                }
            case .transcript?:
                LocalTranscriptFace(
                    terminalId: terminalId,
                    entries: transcript?.entries ?? [],
                    transcript: transcript,
                    live: !LocalPresentation.isDead(terminal),
                    canSend: terminal.state == .running,
                    working: terminal.attentionState == .working,
                    activity: LocalChatActivity.resolve(
                        state: terminal.state, attention: terminal.attentionState,
                        connected: stream?.connState == .connected,
                        hasPendingMessage: transcript?.outbox.messages.contains { $0.delivery != .uncertain } ?? false,
                        latestKind: transcript?.entries.last(where: { $0.role != .user })?.kind
                    ),
                    autofocus: focusComposer,
                    onResume: LocalPresentation.canResume(terminal) ? { await resume() } : nil,
                    resuming: busy,
                    onSend: sendToAgent
                )
            case .screen?:
                screenFace(terminal)
                    .background(TerminalTheme.background(colorScheme))
            }
        }
        .background(Surface.page)
    }

    @ViewBuilder
    private func screenFace(_ terminal: LocalTerminal) -> some View {
        if let stream {
            // A finished terminal replays the screen the daemon recorded at exit,
            // at the grid it ran at. Only when the stream has ended without a byte
            // — a row from before screens were recorded — does the persisted text
            // preview take the terminal's place. Never stack the two.
            if LocalPresentation.isDead(terminal), stream.settled, !stream.outputSeen,
               let preview = terminal.preview, !preview.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Last output").font(.sectionHeader).foregroundStyle(.secondary)
                    ScrollView {
                        Text(preview).font(.monoCaption).foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                }
                .padding(10)
                .frame(maxHeight: .infinity)
            } else {
                LocalTerminalStreamView(stream: stream, focusComposer: focusComposer)
            }
        } else {
            TerminalTheme.background(colorScheme)
        }
    }

    /// The one line the session keeps above the conversation, and only when
    /// it can't wait for the details sheet: why it failed, why it hasn't started.
    @ViewBuilder
    private func notice(_ t: LocalTerminal) -> some View {
        if LocalPresentation.isDead(t), let message = t.errorMessage, !message.isEmpty {
            SessionNotice(text: message, tone: LocalPresentation.stateTone(t))
        } else if t.state == .pending, t.pendingReason == .hostOffline {
            SessionNotice(text: "Starts when the host reconnects", tone: .idle, systemImage: "wifi.slash")
        } else if LocalPresentation.isQueued(t) {
            SessionNotice(text: "\(LocalPresentation.queuePlace(t).capitalizedFirst) for a free agent slot", tone: .idle, systemImage: "clock") {
                Button("Start now") { Task { await start(now: true) } }
                    .font(.footnote.weight(.semibold))
                    .disabled(busy)
            }
        }
    }

    private func identity(_ t: LocalTerminal) -> SessionIdentity {
        let needsYou = LocalPresentation.waitsOnYou(t)
        let runtime: String
        let usageAgent: String?
        if case .agent(let spec) = t.spec {
            runtime = spec.agent.rawValue
            usageAgent = spec.provider == nil ? runtime : nil
        } else {
            runtime = "terminal"
            usageAgent = nil
        }
        var facts: [Text?] = []
        if let host = hosts.first(where: { $0.id == t.hostId }) { facts.append(Text(host.name)) }
        if t.state == .exited, let code = t.exitCode { facts.append(Text("exit \(Int(code))")) }
        if t.state == .pending, t.pendingReason == .hostOffline { facts.append(Text("starts when the host reconnects")) }
        if LocalPresentation.isQueued(t) { facts.append(Text("\(LocalPresentation.queuePlace(t)) for a free agent slot")) }
        if let cost = Cost.formatIfNonZero(t.costUsd) { facts.append(Text(cost)) }
        return SessionIdentity(
            title: t.title,
            runtime: runtime,
            status: needsYou ? LocalPresentation.waitingLabel(t).capitalizedFirst : LocalPresentation.stateLabel(t),
            tone: LocalPresentation.stateTone(t),
            location: t.dir,
            facts: Text.meta(facts),
            message: LocalPresentation.isDead(t) ? t.errorMessage : nil,
            links: WorkFeed.workLinks(ticketUrl: t.ticketUrl, ticketSource: t.ticketSource, ticketExternalId: t.ticketExternalId, scanned: t.links),
            usageAgent: usageAgent,
            hostId: t.hostId
        )
    }

    /// Below the identity in the details sheet: what it runs.
    @ViewBuilder
    private func details(_ t: LocalTerminal) -> some View {
        if let command = t.command, !command.isEmpty {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text("Command").font(.sectionHeader).foregroundStyle(AppTheme.secondaryText)
                Text(command)
                    .font(.monoFootnote)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Spacing.m)
                    .background(Surface.card, in: Radius.smallShape)
            }
        }
    }

    // MARK: Data

    private func load(quiet: Bool = false) async {
        do {
            let result = try await api.getLocalTerminal(terminalId)
            guard !Task.isCancelled else { return }
            terminal = result
            loadError = nil
        } catch {
            guard !Task.isCancelled else { return }
            if !quiet || terminal == nil { loadError = error }
        }
    }

    private func startStream() {
        stream?.disconnect()
        let s = LocalTerminalStream(api: api, terminalId: terminalId)
        s.onStatus = { state, attention in applyStatus(state: state, attention: attention) }
        s.onExit = { code in
            if var t = self.terminal, !LocalPresentation.isDead(t) {
                t = LocalTerminal(copy: t, state: .exited, exitCode: code.map(Double.init))
                self.terminal = t
            }
            Task { await load(quiet: true) }
        }
        stream = s
        s.connect()
    }

    private func startTranscript() {
        guard transcript == nil, let terminal else { return }
        let t = LocalTranscriptModel(api: api, terminalId: terminalId)
        transcript = t
        t.start(live: !LocalPresentation.isDead(terminal))
    }

    private func applyStatus(state: LocalTerminalState, attention: LocalAttentionState) {
        guard let t = terminal else { return }
        if t.state != state || t.attentionState != attention {
            terminal = LocalTerminal(copy: t, state: state, attentionState: attention)
        }
    }

    private func start(now: Bool = false) async {
        busy = true
        do { terminal = try await api.startLocalTerminal(terminalId, now: now) } catch { actionError = error.userMessage }
        busy = false
    }

    private func rename(_ title: String) async {
        let next = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty, next != terminal?.title else { return }
        guard next.count <= 200 else { actionError = "A session name can be at most 200 characters."; return }
        busy = true
        do { terminal = try await api.renameLocalTerminal(terminalId, title: next) } catch { actionError = error.userMessage }
        busy = false
    }

    /// The web's "Resume chat": opens the session again as an interactive chat
    /// in a new terminal, and goes there.
    private func resume() async {
        busy = true
        defer { busy = false }
        do {
            let (next, _) = try await api.resumeLocalTerminal(terminalId)
            await load(quiet: true)
            resumedId = next.id
        } catch { actionError = error.userMessage }
    }

    private func moveToFront() async {
        busy = true
        do { terminal = try await api.moveLocalTerminalToFront(terminalId) } catch { actionError = error.userMessage }
        busy = false
    }

    private func kill(_ signal: String?) async {
        busy = true
        do { try await api.killLocalTerminal(terminalId, signal: signal); await load(quiet: true) } catch { actionError = error.userMessage }
        busy = false
    }

    private func deleteTerminal() async {
        busy = true
        do { try await api.deleteLocalTerminal(terminalId); leaveDetail(pane, dismiss) } catch { actionError = error.userMessage; busy = false }
    }

    private func sendViaRest(_ text: String) async {
        sendText = ""
        guard !text.isEmpty else { return }
        do { try await api.sendLocalTerminalInput(terminalId, data: text) } catch { actionError = error.userMessage }
    }

    private func sendToAgent(_ text: String) async -> Bool {
        guard let transcript else { return false }
        return await transcript.send(text) { message in
            // REST acknowledges forwarding both text and Enter to the machine,
            // including the gap required by agent TUIs. A WS write alone cannot
            // tell us whether the machine was online to receive it.
            try await api.sendLocalTerminalInput(terminalId, data: message + "\r")
        }
    }
}

/// Since the generated model is `let`-only, copy-with helpers for the few
/// fields the stream mutates locally.
extension LocalTerminal {
    init(copy t: LocalTerminal, state: LocalTerminalState? = nil, attentionState: LocalAttentionState? = nil, exitCode: Double? = nil) {
        // Every field carried over: one left out (the agent's session id) reads
        // as nil, and the session would lose its Resume until the next poll.
        self.init(
            id: t.id, hostId: t.hostId, userId: t.userId, workspaceId: t.workspaceId, title: t.title, dir: t.dir,
            command: t.command, spec: t.spec, state: state ?? t.state, pendingReason: t.pendingReason,
            queuePosition: t.queuePosition, exitCode: exitCode ?? t.exitCode, errorMessage: t.errorMessage,
            attentionState: attentionState ?? t.attentionState, attentionReason: t.attentionReason,
            spawnedBy: t.spawnedBy, blueprintId: t.blueprintId, triggerId: t.triggerId, triggerType: t.triggerType,
            ticketSource: t.ticketSource, ticketExternalId: t.ticketExternalId, ticketUrl: t.ticketUrl,
            agentSessionId: t.agentSessionId, resumedFromTerminalId: t.resumedFromTerminalId,
            resumedByTerminalId: t.resumedByTerminalId, workflowRunId: t.workflowRunId, taskId: t.taskId,
            preview: t.preview, links: t.links, usage: t.usage, costUsd: t.costUsd,
            lastActivityAt: t.lastActivityAt, lastInteractedAt: t.lastInteractedAt, snoozedUntil: t.snoozedUntil,
            pinnedAt: t.pinnedAt, createdAt: t.createdAt, updatedAt: t.updatedAt,
            startedAt: t.startedAt, endedAt: t.endedAt
        )
    }
}

// MARK: - Chat ⇄ Terminal toggle (session-view-toggle.tsx)

/// One bar button that flips between the two faces: it names the face it goes
/// to. (A segmented control spent a whole row of a phone screen on two words.)
struct SessionViewToggle: View {
    let view: LocalSessionView
    var onChange: (LocalSessionView) -> Void

    var body: some View {
        let other: LocalSessionView = view == .transcript ? .screen : .transcript
        Button {
            onChange(other)
        } label: {
            if other == .screen {
                Label("Terminal", systemImage: "terminal")
            } else {
                Label("Chat", systemImage: "text.bubble")
            }
        }
        .accessibilityHint(other == .screen ? "Shows the terminal, as it runs" : "Shows the conversation — read it and reply")
        .accessibilityIdentifier("session-view-toggle")
        .sensoryFeedback(.selection, trigger: view)
    }
}

// MARK: - Chat face (transcript-view.tsx + a composer)

struct LocalTranscriptFace: View {
    let terminalId: String
    let entries: [LocalTranscriptEntry]
    /// Paging and load errors (nil in previews: `entries` is everything).
    var transcript: LocalTranscriptModel?
    let live: Bool
    let canSend: Bool
    let working: Bool
    var activity = LocalChatActivity(title: "Ready for your next message")
    var autofocus = false
    /// A finished session that can be picked up again: the dock offers it
    /// where the composer would be.
    var onResume: (() async -> Void)? = nil
    var resuming = false
    var onSend: (String) async -> Bool

    private var log: [AgentLogEntry] {
        transcript?.logEntries ?? LocalTranscriptLog.entries(entries, terminalId: terminalId)
    }

    var body: some View {
        Group {
            if log.isEmpty, let error = transcript?.loadError {
                ContentUnavailableView {
                    Label("Couldn't load the conversation", systemImage: "exclamationmark.bubble")
                } description: {
                    Text(error)
                } actions: {
                    Button("Try again") { transcript?.retry() }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if log.isEmpty {
                ContentUnavailableView {
                    Label(live ? "Nothing yet" : "No conversation recorded", systemImage: "text.bubble")
                } description: {
                    Text(live ? "The conversation shows up here as the agent works." : "Switch to Terminal to see the terminal as it ran.")
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                AgentLogView(
                    entries: log,
                    foldSteps: true,
                    onLoadEarlier: transcript?.hasEarlier == true ? { await transcript?.loadEarlier() } : nil,
                    loadingEarlier: transcript?.loadingEarlier ?? false,
                    working: live && working,
                    sendRevision: transcript?.sendRevision ?? 0
                )
            }
        }
        // The dock floats over the end of the conversation, which scrolls
        // (and stays pinned to its end) above it and above the keyboard.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ChatDock {
                ChatActivityView(title: activity.title, active: activity.active, symbol: activity.symbol,
                                 detail: canSend && working ? "new messages wait their turn" : nil)
                if canSend {
                    CodexQuestionCards(entries: entries, terminalId: terminalId)
                    ChatComposer(placeholder: "Message the agent", autofocus: autofocus, draftKey: "local:\(terminalId)", onSend: onSend)
                } else if let onResume {
                    Button { Task { await onResume() } } label: {
                        Label("Resume chat", systemImage: "arrow.counterclockwise")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(AppTheme.accent)
                    .disabled(resuming)
                    .padding(.horizontal, Spacing.m)
                    .padding(.bottom, Spacing.s)
                    .accessibilityHint("Opens this session again as an interactive chat in a new terminal")
                    .accessibilityIdentifier("transcript-resume")
                }
            }
        }
        .background(Surface.page)
    }
}

// MARK: - Terminal face (status strip + grid strip + SwiftTerm + extra keys)

struct LocalTerminalStreamView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    let stream: LocalTerminalStream
    var focusComposer = false
    @State private var keyboardShown = false

    var body: some View {
        VStack(spacing: 0) {
            // Only speak up when the stream isn't healthy — the header carries the
            // state / attention badges, so a "connected · running" strip is noise.
            if stream.connState != .connected {
                strip(dot: connColor(stream.connState), text: Text(connLabel(stream.connState)))
            }
            if let grid = stream.foreignGrid {
                strip(dot: Tone.working.color, text: Text(stream.recorded ? "Recorded screen" : "Sized for another device") + Text("  \(grid.cols)×\(grid.rows)").foregroundStyle(.tertiary)) {
                    if !stream.recorded {
                        Button {
                            stream.claim()
                        } label: {
                            Label("Use this screen", systemImage: "arrow.up.left.and.arrow.down.right")
                                .font(.caption2.weight(.semibold))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(.primary)
                    }
                }
            }
            ZStack(alignment: .top) {
                SwiftTermView(stream: stream)
                if let message = stream.errorMessage {
                    errorBanner(message)
                }
            }
            TerminalKeyBar(
                enabled: stream.connState == .connected,
                applicationCursor: stream.bridge.applicationCursor,
                send: { stream.typed(bytes: $0) },
                keyboardShown: keyboardShown,
                toggleKeyboard: {
                    if stream.bridge.isFocused { stream.bridge.blur() } else { stream.bridge.focus() }
                    keyboardShown = stream.bridge.isFocused
                }
            )
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in keyboardShown = true }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in keyboardShown = false }
        }
        .onAppear {
            if focusComposer {
                Task {
                    try? await Task.sleep(for: .milliseconds(600))
                    stream.bridge.focus()
                    keyboardShown = stream.bridge.isFocused
                }
            }
        }
        // The grid goes to the screen in use: this face on screen, the app in front.
        .onChange(of: ObjectIdentifier(stream), initial: true) { _, _ in
            stream.setShowing(scenePhase != .background)
        }
        .onChange(of: scenePhase) { _, phase in stream.setShowing(phase != .background) }
        .onDisappear { stream.setShowing(false) }
    }

    private func strip<Trailing: View>(dot: SwiftUI.Color, text: Text, @ViewBuilder trailing: () -> Trailing = { EmptyView() }) -> some View {
        HStack(spacing: 6) {
            Circle().fill(dot).frame(width: 6, height: 6)
            text.lineLimit(2)
            Spacer()
            trailing()
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(TerminalTheme.background(colorScheme))
        .overlay(alignment: .bottom) { Divider().opacity(0.5) }
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: stream.retrying ? "wifi.exclamationmark" : "exclamationmark.triangle")
            VStack(alignment: .leading, spacing: 2) {
                Text(message).font(.footnote.weight(.medium))
                if stream.retrying {
                    Text("Retrying every 2s — start `optio local up` on the host.").font(.caption2).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if !stream.retrying, stream.connState == .disconnected {
                Button("Reconnect") { stream.reconnect() }.font(.caption.weight(.semibold))
            }
        }
        .padding(10)
        .floatingGlass(in: Radius.cardShape)
        .foregroundStyle(AnyShapeStyle(StatusColor.yellow))
        .padding(10)
    }

    private func connColor(_ s: LocalTerminalStream.ConnState) -> SwiftUI.Color {
        switch s {
        case .connecting: return Tone.idle.color
        case .connected: return Tone.success.color
        case .reconnecting: return Tone.warning.color
        case .disconnected: return Tone.warning.color
        }
    }

    private func connLabel(_ s: LocalTerminalStream.ConnState) -> String {
        switch s {
        case .connecting: return "connecting…"
        case .connected: return "connected"
        case .reconnecting: return "reconnecting…"
        case .disconnected: return "disconnected"
        }
    }
}

// MARK: - SwiftTerm wrapper

struct SwiftTermView: UIViewRepresentable {
    let stream: LocalTerminalStream
    @Environment(\.colorScheme) private var colorScheme

    func makeCoordinator() -> Coordinator { Coordinator(stream: stream) }

    func makeUIView(context: Context) -> LocalTerminalHostView {
        let font = UIFont.monospacedSystemFont(ofSize: TerminalSizing.baseFontPt, weight: .regular)
        let view = ScrollableTerminalView(frame: CGRect(x: 0, y: 0, width: 360, height: 400), font: font)
        view.terminalDelegate = context.coordinator
        TerminalTheme.apply(to: view, scheme: colorScheme)
        context.coordinator.scheme = colorScheme
        // Prompts to an agent are prose: keep iOS autocorrect, spell check and the
        // predictive bar. Smart quotes/dashes stay off so shell input survives.
        view.autocorrectionType = .default
        view.spellCheckingType = .default
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        // Our own extra-keys bar lives in SwiftUI; drop SwiftTerm's accessory.
        view.inputAccessoryView = nil
        view.allowMouseReporting = false
        // Taking the keyboard is the explicit "this screen is in use" signal.
        view.onFocus = { [weak stream] in stream?.claim() }
        let host = LocalTerminalHostView(terminal: view, baseFont: font)
        stream.bridge.attach(host, mode: stream.mode)
        return host
    }

    func updateUIView(_ uiView: LocalTerminalHostView, context: Context) {
        context.coordinator.stream = stream
        if stream.bridge.host !== uiView { stream.bridge.attach(uiView, mode: stream.mode) }
        if context.coordinator.scheme != colorScheme {
            context.coordinator.scheme = colorScheme
            TerminalTheme.apply(to: uiView.terminal, scheme: colorScheme)
            uiView.backgroundColor = uiView.terminal.backgroundColor
        }
    }

    static func dismantleUIView(_ uiView: LocalTerminalHostView, coordinator: Coordinator) {
        uiView.terminal.terminalDelegate = nil
        uiView.terminal.onFocus = nil
    }

    /// SwiftTerm calls its delegate on the main thread; the stream is main-actor.
    final class Coordinator: NSObject, TerminalViewDelegate {
        var stream: LocalTerminalStream
        var scheme: ColorScheme?
        init(stream: LocalTerminalStream) { self.stream = stream }

        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            MainActor.assumeIsolated { stream.viewGridChanged(TerminalGrid(cols: newCols, rows: newRows)) }
        }

        func setTerminalTitle(source: TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

        /// Keystrokes and the terminal's own replies to queries (cursor position,
        /// device attributes) both arrive here, so this can't be the claim signal —
        /// a replayed `ESC[6n` would otherwise resize the PTY on attach. Keystrokes
        /// need the keyboard, and taking it (`onFocus`) is what claims the grid.
        func send(source: TerminalView, data: ArraySlice<UInt8>) {
            let bytes = Array(data)
            MainActor.assumeIsolated { stream.sendInput(bytes: bytes) }
        }

        func scrolled(source: TerminalView, position: Double) {}

        func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
            if let url = URL(string: link) { MainActor.assumeIsolated { UIApplication.shared.open(url) } }
        }

        func bell(source: TerminalView) {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        }

        /// What the program copies (OSC 52: Claude Code's copy-on-select and
        /// `/copy`, tmux) goes on the clipboard — unless it's in replayed output,
        /// which would re-copy something from long ago each time the session opens.
        func clipboardCopy(source: TerminalView, content: Data) {
            MainActor.assumeIsolated {
                guard !stream.bridge.replaying else { return }
                UIPasteboard.general.string = String(decoding: content, as: UTF8.self)
            }
        }

        /// A program can't read the clipboard (OSC 52 `?`): whatever was last
        /// copied on this phone isn't the program's to see.
        func clipboardRead(source: TerminalView) -> Data? { nil }

        func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}
