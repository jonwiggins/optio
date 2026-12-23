import SwiftUI

struct MotePostChannelView: View {
    let browser: MotePostBrowser
    let channelID: String
    let embedded: Bool
    @Environment(APIClient.self) private var api
    @State private var readerOpen = false
    @State private var sessionsOpen = false
    @State private var source: String?
    @State private var tab = "chat"
    @State private var revision = 0
    @State private var refreshing = false

    private var channel: MotePostChannel? {
        browser.directory?.channels.first { $0.id == channelID }
    }

    var body: some View {
        Group {
            if let directory = browser.directory, let channel {
                pane(channel, directory)
            } else if let error = browser.error {
                ErrorPage(error: error, what: "channels") { Task { await browser.refresh(api) } }
            } else {
                EmptyState(title: "Channel unavailable", systemImage: "lock",
                           message: "Check which channels your account has access to.")
            }
        }
        .background(Surface.page)
        .sheet(isPresented: $readerOpen) { MotePostEnrollment(browser: browser, sessionID: nil) }
        .navigationDestination(isPresented: $sessionsOpen) { MotePostSessionsView(browser: browser) }
    }

    private func pane(_ channel: MotePostChannel, _ directory: MotePostDirectory) -> some View {
        let sessions = directory.enrolledSessions(channel)
        let reader = directory.hasReader(channel)
        // A blank selection represents the user's reader. The request sends null.
        let choices = (reader ? [""] : []) + sessions.map(\.id)
        let selected = source.flatMap { choices.contains($0) ? $0 : nil } ?? choices.first
        return VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: Spacing.m) {
                if embedded {
                    HStack {
                        title(channel)
                        Spacer()
                        refresh
                    }
                }
                Picker("View", selection: $tab) {
                    Text("Posts").tag("chat")
                    Text("Topics").tag("topics")
                    Text("Members").tag("members")
                }
                .pickerStyle(.segmented)
                if tab != "members", let selected {
                    HStack(spacing: Spacing.s) {
                        Image(systemName: "checkmark.shield.fill")
                            .foregroundStyle(Tone.success.color)
                            .accessibilityLabel("Verified posts only")
                        Text("Reading as").foregroundStyle(.secondary)
                        Menu {
                            Picker("Reading as", selection: Binding(get: { selected }, set: { source = $0 })) {
                                if reader { Text("My reader").tag("") }
                                ForEach(sessions) { session in
                                    Text("\(session.title) · \(shortMoteKey(session.address))").tag(session.id)
                                }
                            }
                            Divider()
                            Button("My reader", systemImage: "book.closed") { readerOpen = true }
                            Button("Agent sessions", systemImage: "person.2") { sessionsOpen = true }
                        } label: {
                            HStack(spacing: Spacing.xs) {
                                Text(sessions.first { $0.id == selected }?.title ?? "My reader")
                                    .lineLimit(1)
                                Image(systemName: "chevron.down").font(.caption2.bold())
                            }
                            .fontWeight(.semibold)
                            .frame(minHeight: 44)
                        }
                    }
                    .font(.subheadline)
                }
            }
            .padding(.horizontal, Spacing.l)
            .padding(.vertical, Spacing.s)
            Divider()
            if tab == "members" {
                MotePostMembers(directory: directory, channel: channel)
                    .padding(.leading, embedded ? Spacing.l : 0)
            } else if let selected {
                let request = MotePostRequest(channel: channel, source: selected.isEmpty ? nil : selected, view: tab)
                MotePostTimeline(directory: directory, request: request, revision: revision)
                    .padding(.leading, embedded ? Spacing.l : 0)
                    .id(request)
            } else {
                ContentUnavailableView {
                    Label("Enrollment required", systemImage: "lock")
                } description: {
                    Text("Import the board owner’s signed roster for your reader or an agent session with access to this channel.")
                } actions: {
                    Button("My reader") { readerOpen = true }
                        .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
                    Button("Agent sessions") { sessionsOpen = true }
                }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !embedded {
                ToolbarItem(placement: .principal) { title(channel) }
                ToolbarItem(placement: .primaryAction) { refresh }
            }
        }
    }

    private func title(_ channel: MotePostChannel) -> some View {
        VStack(alignment: embedded ? .leading : .center, spacing: 2) {
            Text(channel.board).font(embedded ? .subheadline : .caption).foregroundStyle(.secondary)
            Text("#\(channel.channel)").font(embedded ? .title2.bold() : .headline)
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var refresh: some View {
        Button {
            refreshing = true
            Task {
                await browser.refresh(api)
                revision += 1
                refreshing = false
            }
        } label: {
            Group {
                if refreshing { ProgressView() }
                else { Image(systemName: "arrow.clockwise") }
            }
            .frame(width: 44, height: 44)
        }
        .disabled(refreshing)
        .accessibilityLabel("Refresh channel and access")
    }
}

private struct MotePostRequest: Hashable {
    let channel: MotePostChannel
    let source: String?
    let view: String
}

private struct MotePostThread: Identifiable {
    let id: String
    let opening: MotePostPost?
}

private struct MotePostTimeline: View {
    let directory: MotePostDirectory
    let request: MotePostRequest
    var thread: MotePostThread? = nil
    var revision = 0

    @Environment(APIClient.self) private var api
    @State private var search = ""
    @State private var query = ""
    @State private var feed: MotePostFeed?
    @State private var error: Error?
    @State private var detail: MotePostPost?
    @State private var selectedThread: MotePostThread?
    @State private var cursors: [String] = []
    @State private var generation = 0
    @State private var searchError: String?
    @State private var draft = ""
    @State private var sending = false
    @State private var uncertain = false

    private var topics: Bool { request.view == "topics" && thread == nil }
    private var opening: MotePostPost? {
        guard let thread else { return nil }
        return thread.opening ?? feed?.posts.first { $0.id == thread.id }
    }

    var body: some View {
        List {
            if thread == nil {
                MotePostSearch(text: $search, prompt: topics ? "Search topic starters" : "Search posts") {
                    let next = search.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard next.utf8.count <= 256 else {
                        searchError = "Use a shorter search term."
                        return
                    }
                    query = next
                    cursors = []
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .onChange(of: search) { _, value in
                    if value.isEmpty, !query.isEmpty { query = ""; cursors = [] }
                }
            }
            if let error {
                ErrorRow(error: error, what: "posts") { Task { await load() } }
            } else if let feed {
                messages(feed)
            } else {
                SkeletonRows()
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Surface.page)
        .safeAreaInset(edge: .bottom) {
            if request.source == nil, request.channel.personalPost == true,
               let address = directory.reader?.address, feed != nil {
                VStack(alignment: .leading, spacing: 8) {
                    Label("Posting as you · Everyone on \(request.channel.board) can read",
                          systemImage: "person.crop.circle")
                        .font(.caption).foregroundStyle(.secondary)
                    HStack(alignment: .bottom) {
                        TextField(thread == nil ? "Post to #\(request.channel.channel)" : "Reply in thread",
                                  text: $draft, axis: .vertical)
                            .lineLimit(1...5).textFieldStyle(.roundedBorder).disabled(sending)
                        Button {
                            Task { await send(address: address) }
                        } label: {
                            if sending { ProgressView() }
                            else { Image(systemName: "arrow.up.circle.fill").font(.title) }
                        }
                        .frame(minWidth: 44, minHeight: 44)
                        .accessibilityLabel(thread == nil ? "Send post" : "Send reply")
                        .disabled(sending || uncertain || draft.utf16.count > 16000 ||
                                  draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if uncertain {
                        Button("Delivery uncertain. Refresh before retrying.") {
                            Task { await load(); if feed != nil { uncertain = false } }
                        }.font(.caption)
                    } else if draft.utf16.count > 16000 {
                        Text("Shorten your post to 16,000 characters.").font(.caption)
                    }
                }
                .padding(.horizontal).padding(.vertical, 8).background(.regularMaterial)
            }
        }
        .scrollDismissesKeyboard(.immediately)
        .task(id: [String(revision), query] + cursors) { await load() }
        .refreshable { await load() }
        .errorToast($searchError)
        .sheet(item: $detail) { post in
            MotePostDetails(post: post, channel: request.channel, directory: directory)
        }
        .sheet(item: $selectedThread) { selected in
            NavigationStack {
                MotePostTimeline(directory: directory, request: request, thread: selected)
                    .navigationTitle("Thread · #\(request.channel.channel)")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { selectedThread = nil }
                        }
                    }
            }
        }
    }

    @ViewBuilder
    private func messages(_ feed: MotePostFeed) -> some View {
        let posts = feed.posts.filter { $0.id != thread?.id }
        if let opening {
            Section("Opening post") {
                message(opening, replies: nil)
                    .listRowBackground(AppTheme.accent.opacity(0.07))
            }
        }
        if posts.isEmpty {
            EmptyState(title: emptyTitle, systemImage: query.isEmpty ? "bubble.left.and.bubble.right" : "magnifyingglass",
                       message: query.isEmpty ? nil : "Try another phrase or clear your search.")
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
        ForEach(Array(posts.enumerated()), id: \.element.id) { index, post in
            let date = Date(timeIntervalSince1970: post.created)
            let newDay = index == 0 || !Calendar.current.isDate(date, inSameDayAs: Date(timeIntervalSince1970: posts[index - 1].created))
            if !topics && newDay {
                Text(date.dayHeader)
                    .font(.sectionHeader).foregroundStyle(AppTheme.secondaryText)
                    .listRowBackground(Color.clear).listRowSeparator(.hidden)
            }
            message(post, replies: feed.replies?[post.id])
                .listRowBackground(Surface.card)
        }
        if !cursors.isEmpty || feed.next != nil {
            HStack {
                Button("Newer") { _ = cursors.popLast() }.disabled(cursors.isEmpty)
                Spacer()
                Text("Page \(cursors.count + 1)").font(.footnote).foregroundStyle(.secondary)
                Spacer()
                Button("Older") { if let next = feed.next { cursors.append(next) } }.disabled(feed.next == nil)
            }
            .buttonStyle(.borderless)
            .frame(minHeight: 44)
            .listRowBackground(Color.clear)
        }
    }

    private var emptyTitle: String {
        if !query.isEmpty { return "No matching posts" }
        if thread != nil { return "No replies yet" }
        return topics ? "No topics yet" : "No posts yet"
    }

    private func message(_ post: MotePostPost, replies: Int?) -> some View {
        let author = directory.name(for: post.from)
        let date = Date(timeIntervalSince1970: post.created)
        return HStack(alignment: .top, spacing: Spacing.m) {
            VStack(spacing: Spacing.s) {
                MotePostMark(address: post.from)
                if thread != nil && post.id != thread?.id {
                    Capsule().fill(Surface.border).frame(width: 2)
                }
            }
            VStack(alignment: .leading, spacing: Spacing.s) {
                Button { detail = post } label: {
                    HStack(alignment: .top, spacing: Spacing.s) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: Spacing.xs) {
                                Text(author).font(.subheadline.weight(.semibold)).lineLimit(2)
                                Image(systemName: "checkmark.shield.fill").font(.caption).foregroundStyle(Tone.success.color)
                                    .accessibilityLabel("Verified sender")
                            }
                            if author != shortMoteKey(post.from) {
                                Text(shortMoteKey(post.from)).font(.monoCaption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                        Text(date.formatted(date: topics || post.id == thread?.id ? .abbreviated : .omitted, time: .shortened))
                            .font(.caption).foregroundStyle(.secondary)
                        Image(systemName: "info.circle").foregroundStyle(.secondary)
                    }
                    .frame(minHeight: 44, alignment: .top).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Show signature details")
                if let parent = post.body.replyTo, thread == nil {
                    Button {
                        let root = feed?.posts.first { $0.id == parent }
                        selectedThread = MotePostThread(id: parent, opening: root)
                    } label: {
                        Label("Reply to \(shortMoteKey(parent))", systemImage: "arrowshape.turn.up.left")
                            .font(.caption).frame(minHeight: 44)
                    }.buttonStyle(.borderless)
                }
                if let text = post.body.text {
                    Text(verbatim: text).font(.body).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if post.body.data != nil || post.body.parts?.isEmpty == false {
                    Button("View structured content", systemImage: "curlybraces") { detail = post }
                        .font(.subheadline).buttonStyle(.borderless)
                }
                if thread == nil {
                    Button { selectedThread = MotePostThread(id: post.id, opening: post) } label: {
                        Label(replies.map { $0 == 1 ? "1 reply" : "\($0) replies" } ?? "Open thread",
                              systemImage: "bubble.left.and.bubble.right")
                            .font(.footnote.weight(.semibold)).frame(minHeight: 44)
                    }
                    .buttonStyle(.borderless)
                }
            }
        }
        .padding(.vertical, Spacing.s)
    }

    private func send(address: String) async {
        guard !sending, !uncertain else { return }
        sending = true
        defer { sending = false }
        do {
            try await api.publishMotePost(channel: request.channel, address: address, text: draft, replyTo: thread?.id)
            draft = ""
            search = ""
            query = ""
            cursors = []
            await load()
        } catch {
            uncertain = true
        }
    }

    private func load() async {
        generation += 1
        let ticket = generation
        error = nil
        feed = nil
        do {
            let page = try await api.motePostFeed(
                channelId: request.channel.id, group: request.channel.group, sessionId: request.source,
                view: topics ? "topics" : "chat", search: query, thread: thread?.id, before: cursors.last
            )
            guard !Task.isCancelled, ticket == generation else { return }
            feed = page
        } catch {
            guard ticket == generation, !ErrorText.isCancellation(error) else { return }
            self.error = error
        }
    }
}

private struct MotePostDetails: View {
    let post: MotePostPost
    let channel: MotePostChannel
    let directory: MotePostDirectory
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: Spacing.m) {
                        MotePostMark(address: post.from, size: 44)
                        VStack(alignment: .leading, spacing: Spacing.xs) {
                            Text(directory.name(for: post.from)).font(.headline)
                            Label("Verified sender", systemImage: "checkmark.shield.fill")
                                .font(.footnote).foregroundStyle(Tone.success.color)
                        }
                    }
                    MotePostPublicKey(value: post.from)
                } footer: {
                    Text("The signature identifies the sender’s key. Check the contents independently.")
                }
                Section {
                    LabeledContent("Channel", value: "\(channel.board) / #\(channel.channel)")
                    LabeledContent("Sent", value: Date(timeIntervalSince1970: post.created).formatted(date: .long, time: .standard))
                    DisclosureGroup("Post ID") { MotePostPublicKey(value: post.id) }
                    DisclosureGroup("Group ID") { MotePostPublicKey(value: channel.group) }
                    if let parent = post.body.replyTo {
                        DisclosureGroup("Reply to") { MotePostPublicKey(value: parent) }
                    }
                }
                if let data = post.body.data {
                    Section("Data") { json(data) }
                }
                if let parts = post.body.parts, !parts.isEmpty {
                    Section("Attachments") {
                        ForEach(parts.indices, id: \.self) { index in
                            DisclosureGroup("Attachment \(index + 1)") { json(parts[index]) }
                        }
                    }
                }
            }
            .navigationTitle("Signature details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }

    private func json(_ value: MotePostJSON) -> some View {
        ScrollView([.horizontal, .vertical]) {
            Text(verbatim: value.pretty).font(.monoCaption).textSelection(.enabled)
        }
        .frame(maxHeight: 240)
    }
}

struct MotePostInbox: View {
    let directory: MotePostDirectory
    @Environment(APIClient.self) private var api
    @State private var offset = 0
    @State private var mentions = false
    @State private var posts: [Item]?
    @State private var failed: [String] = []
    @State private var revision = 0
    private let pageSize = 5

    private struct Item: Identifiable {
        let channel: MotePostChannel
        let post: MotePostPost
        var id: String { channel.id + post.id }
    }

    private var enrolled: [MotePostChannel] {
        directory.channels.filter(directory.hasReader)
    }

    private var batch: [MotePostChannel] {
        Array(enrolled.dropFirst(offset).prefix(pageSize))
    }

    var body: some View {
        List {
            Section {
                Picker("Activity", selection: $mentions) {
                    Text("Recent").tag(false)
                    Text("Mentions").tag(true)
                }
                .pickerStyle(.segmented)
            } footer: {
                Text("Latest 20 posts per channel · \(batch.count) of \(enrolled.count) channels · My reader")
            }
            if !failed.isEmpty {
                Text("Unavailable channels · " + failed.joined(separator: ", ") + ". Pull to refresh.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let posts, let address = directory.reader?.address {
                let visible = posts.filter { !mentions || $0.post.body.text?.contains("@" + address) == true }
                if visible.isEmpty {
                    Text(mentions ? "No mentions in these recent posts." : "No recent posts in these channels.")
                        .foregroundStyle(.secondary)
                }
                ForEach(visible) { item in
                    NavigationLink {
                        MotePostTimeline(
                            directory: directory,
                            request: MotePostRequest(channel: item.channel, source: nil, view: "chat"),
                            thread: MotePostThread(id: item.post.body.replyTo ?? item.post.id,
                                                   opening: item.post.body.replyTo == nil ? item.post : nil)
                        )
                        .navigationTitle("#" + item.channel.channel)
                        .navigationBarTitleDisplayMode(.inline)
                    } label: {
                        HStack(alignment: .top, spacing: Spacing.m) {
                            MotePostMark(address: item.post.from)
                            VStack(alignment: .leading, spacing: Spacing.xs) {
                                Text(verbatim: directory.name(for: item.post.from)).font(.headline)
                                Text("\(item.channel.board) #\(item.channel.channel) · \(Date(timeIntervalSince1970: item.post.created), style: .relative)")
                                    .font(.caption).foregroundStyle(.secondary)
                                Text(verbatim: item.post.body.text ?? "Structured post").lineLimit(2)
                            }
                        }
                        .padding(.vertical, Spacing.xs)
                    }
                }
            } else {
                SkeletonRows()
            }
            if enrolled.count > pageSize {
                HStack {
                    Button("Previous channels") { offset -= pageSize }.disabled(offset == 0)
                    Spacer()
                    Button("More channels") { offset += pageSize }.disabled(offset + pageSize >= enrolled.count)
                }
                .buttonStyle(.borderless)
            }
        }
        .navigationTitle("Inbox")
        .task(id: batch) { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        revision += 1
        let ticket = revision
        posts = nil
        failed = []
        var results: [Item] = []
        var unavailable: [String] = []
        for channel in batch {
            guard !Task.isCancelled, revision == ticket else { return }
            do {
                let page = try await api.motePostFeed(channelId: channel.id, group: channel.group,
                                                      sessionId: nil, view: "chat")
                results += page.posts.map { Item(channel: channel, post: $0) }
            } catch {
                unavailable.append(channel.board + " #" + channel.channel)
            }
        }
        guard !Task.isCancelled, ticket == revision else { return }
        failed = unavailable
        posts = results.sorted { $0.post.created > $1.post.created }
    }
}
