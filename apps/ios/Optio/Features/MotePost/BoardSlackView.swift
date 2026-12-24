import SwiftUI

struct SlackDestination {
    let board: MotePostChannel
    let directory: MotePostDirectory
    let address: String
    let posted: () -> Void
}

struct BoardSlackView: View {
    let destination: SlackDestination
    @Environment(APIClient.self) private var api
    @Environment(\.dismiss) private var dismiss
    @State private var token = ""
    @State private var connection: BoardSlack?
    @State private var busy = false
    @State private var problem: String?
    @State private var grants: [String: Set<String>] = [:]

    var body: some View {
        NavigationStack {
            Group {
                if let connection {
                    SlackChannels(connection: connection, destination: destination, grants: $grants)
                } else {
                    signIn
                }
            }
            .navigationTitle(connection?.workspace ?? "Slack")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(connection == nil ? "Done" : "Disconnect") {
                        if connection == nil { dismiss() }
                        else { Task { await disconnect() } }
                    }
                    .disabled(busy)
                }
            }
        }
        .interactiveDismissDisabled(busy || connection != nil)
        .alert("Slack", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK") {}
        } message: { Text(problem ?? "") }
        .task(id: connection?.expires) {
            guard let date = connection?.expires else { return }
            do { try await Task.sleep(for: .seconds(max(0, date.timeIntervalSinceNow))) }
            catch { return }
            connection = nil
            grants = [:]
            problem = "Session expired. Reconnect to read Slack."
        }
        .onDisappear {
            if let connection { Task { try? await connection.disconnect() } }
            token = ""
            connection = nil
        }
    }

    private var signIn: some View {
        Form {
            Section {
                Label("Read Slack in Optio", systemImage: "text.bubble")
                    .font(.headline)
                Text("Browse channels and threads. Choose a message to discuss in #\(destination.board.channel). Nothing is sent to Slack.")
            }
            Section {
                SecureField("Bot token (xoxb-…)", text: $token)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .disabled(busy)
                Button { Task { await connect() } } label: {
                    if busy { ProgressView() } else { Text("Connect read-only") }
                }
                .disabled(busy || token.isEmpty)
            } header: { Text("Slack workspace") } footer: {
                Text("Invite your bot to the channels you want to read. Give it channels:read and channels:history. For private channels also add groups:read and groups:history.")
            }
            Section {
                if BoardSlack.Proxy(api) == nil {
                    Label("Device only", systemImage: "iphone")
                    Text("Your token goes directly to Slack. This Optio server uses HTTP, so group quotes cross the network unencrypted. Use HTTPS or the localhost web app to grant agents ongoing access.")
                } else {
                    Label("Temporary connection", systemImage: "lock")
                    Text("Your Optio server holds the token in memory for up to eight hours. You choose which agents can read each channel. Disconnect to revoke their access.")
                }
            }.font(.subheadline)
        }
    }

    private func connect() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let value = token.trimmingCharacters(in: .whitespacesAndNewlines)
        token = ""
        do { connection = try await BoardSlack.connect(value, proxy: BoardSlack.Proxy(api)) }
        catch { problem = slackError(error) }
    }

    private func disconnect() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await connection?.disconnect()
            connection = nil
            grants = [:]
            dismiss()
        } catch {
            problem = "Couldn’t confirm disconnection. Retry to revoke access. Sessions expire after eight hours."
        }
    }
}

private func slackError(_ error: Error) -> String {
    ((error as? BoardSlack.Failure) ?? .unavailable).localizedDescription
}

private struct SlackChannels: View {
    let connection: BoardSlack
    let destination: SlackDestination
    @Binding var grants: [String: Set<String>]

    var body: some View {
        SlackList(load: { cursor -> ([BoardSlackChannel], String?) in
            let page = try await connection.page(cursor: cursor)
            return (page.channels ?? [], page.cursor)
        }) {
            Section {
                Label("Read-only until \(connection.expires.formatted(date: .omitted, time: .shortened))",
                      systemImage: "clock")
                Text("Only channels your bot has joined appear here.").foregroundStyle(.secondary)
            }.font(.subheadline)
        } row: { channel in
            NavigationLink {
                SlackMessages(connection: connection, destination: destination, channel: channel,
                              granted: Binding(get: { grants[channel.id] ?? [] },
                                               set: { grants[channel.id] = $0 }), thread: nil)
            } label: {
                Label(channel.name, systemImage: channel.locked ? "lock" : "number")
                if let count = grants[channel.id]?.count, count > 0 {
                    Text("\(count) agents").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }
}

private struct SlackMessages: View {
    let connection: BoardSlack
    let destination: SlackDestination
    let channel: BoardSlackChannel
    @Binding var granted: Set<String>
    let thread: String?
    @State private var access = false
    @State private var selected: BoardSlackMessage?

    var body: some View {
        SlackList(load: { cursor -> ([BoardSlackMessage], String?) in
            let page = try await connection.page(channel: channel, thread: thread, cursor: cursor)
            return (page.messages ?? [], page.cursor)
        }) {
            if thread == nil, connection.canGrant {
                Button { access = true } label: {
                    Label("Agent access · \(granted.count)", systemImage: "person.2")
                }
            }
        } row: { message in
            VStack(alignment: .leading, spacing: Spacing.s) {
                HStack {
                    Text(verbatim: message.author).font(.subheadline.bold())
                    Spacer()
                    if let value = Double(message.ts) {
                        Text(Date(timeIntervalSince1970: value), format: .dateTime.month().day().hour().minute())
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                Text(verbatim: message.text ?? "").fixedSize(horizontal: false, vertical: true)
                if message.text?.isEmpty == false {
                    Button("Discuss in #\(destination.board.channel)", systemImage: "quote.bubble") {
                        selected = message
                    }.buttonStyle(.borderless).font(.subheadline)
                }
            }.padding(.vertical, Spacing.s)
            if thread == nil, message.replyCount > 0 {
                NavigationLink {
                    SlackMessages(connection: connection, destination: destination, channel: channel,
                                  granted: $granted, thread: message.ts)
                } label: {
                    Text(message.replyCount == 1 ? "1 reply" : "\(message.replyCount) replies")
                        .font(.subheadline.bold()).foregroundStyle(AppTheme.accent)
                }
            }
        }
        .navigationTitle(thread == nil ? "#\(channel.name)" : "Thread")
        .sheet(item: $selected) { message in
            SlackQuote(destination: destination, quote: message.quote(in: channel))
        }
        .sheet(isPresented: $access) {
            SlackAccess(connection: connection, channel: channel, destination: destination,
                        granted: $granted, selection: granted)
        }
    }
}

private struct SlackList<Item: Identifiable, Header: View, Row: View>: View {
    let load: (String?) async throws -> ([Item], String?)
    @ViewBuilder let header: () -> Header
    @ViewBuilder let row: (Item) -> Row
    @State private var items: [Item] = []
    @State private var cursor: String?
    @State private var loading = false
    @State private var problem: String?
    @State private var started = false

    var body: some View {
        List {
            header()
            ForEach(items) { item in row(item) }
            if loading {
                ProgressView()
            } else if let problem {
                Text(problem).foregroundStyle(.secondary)
                Button("Retry") { Task { await fetch(cursor) } }
            } else if let cursor {
                Button("Load more") { Task { await fetch(cursor) } }
            } else if started && items.isEmpty {
                Text("Nothing to show").foregroundStyle(.secondary)
            }
        }
        .task { if !started { await fetch(nil) } }
        .refreshable { await fetch(nil) }
    }

    private func fetch(_ next: String?) async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let (batch, more) = try await load(next)
            var seen = next == nil ? Set<Item.ID>() : Set(items.map(\.id))
            items = (next == nil ? [] : items) + batch.filter { seen.insert($0.id).inserted }
            cursor = more
            problem = nil
            started = true
        } catch { if !Task.isCancelled { problem = slackError(error) } }
    }
}

private struct SlackAccess: View {
    let connection: BoardSlack
    let channel: BoardSlackChannel
    let destination: SlackDestination
    @Binding var granted: Set<String>
    @State var selection: Set<String>
    @Environment(\.dismiss) private var dismiss
    @State private var busy = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Selected agents can read all available history in #\(channel.name) until you disconnect or this session expires. Anyone directing them may see this content.")
                    Text("New Slack messages won’t wake agents.").foregroundStyle(.secondary)
                }
                Section("Agents in #\(destination.board.channel)") {
                    ForEach(destination.directory.agents(in: destination.board)) { agent in
                        Toggle(agent.mention, isOn: Binding(get: { selection.contains(agent.id) }, set: {
                            if $0 { selection.insert(agent.id) } else { selection.remove(agent.id) }
                        }))
                    }
                    if !selection.isEmpty { Button("Clear selection") { selection = [] } }
                    if let problem { Text(problem).foregroundStyle(.secondary) }
                }
            }
            .disabled(busy)
            .navigationTitle("Agent access").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(selection.isEmpty ? "Revoke" : "Save") { Task { await save() } }
                        .disabled(busy || (selection == granted && problem == nil) || selection.count > 24)
                }
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func save() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await connection.grant(selection, channel: channel.id, board: destination.board.id)
            granted = selection
            dismiss()
        } catch { problem = "Couldn’t confirm access. Retry or disconnect to revoke all access." }
    }
}

private struct SlackQuote: View {
    let destination: SlackDestination
    let quote: String
    @Environment(APIClient.self) private var api
    @Environment(\.dismiss) private var dismiss
    @State private var note = ""
    @State private var confirm = false
    @State private var sending = false
    @State private var uncertain = false

    private var post: String { (quote + "\n\n" + note).trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.m) {
                    Label("Visible to the whole group in \(destination.board.board) / #\(destination.board.channel)",
                          systemImage: "person.2").font(.headline)
                    Text(verbatim: quote).foregroundStyle(.secondary)

                }.frame(maxWidth: .infinity, alignment: .leading).padding()
            }
            .safeAreaInset(edge: .bottom) {
                MotePostComposer(channel: destination.board,
                                 mentions: BoardMentions(directory: destination.directory, channel: destination.board),
                                 replying: false, draft: $note, sending: sending, uncertain: uncertain,
                                 send: { confirm = true }, checkDelivery: { destination.posted(); dismiss() },
                                 quote: quote)

            }
            .navigationTitle("Quote in Optio").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(sending) }
            }
            .confirmationDialog("This copies the quote and your message to the whole group.", isPresented: $confirm,
                                titleVisibility: .visible) {
                Button("Post to #\(destination.board.channel)") { Task { await send() } }
                    .disabled(post.utf16.count > 16_000)
            }
        }
        .interactiveDismissDisabled(sending)
    }

    private func send() async {
        guard !sending, !uncertain, post.utf16.count <= 16_000 else { return }
        sending = true
        defer { sending = false }
        do {
            try await api.publishMotePost(channel: destination.board, address: destination.address,
                                          text: post, replyTo: nil)
            destination.posted()
            dismiss()
        } catch { uncertain = true }
    }
}
