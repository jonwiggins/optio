import SwiftUI

struct MotePostChannelView: View {
    let browser: MotePostBrowser
    let channelID: String
    let embedded: Bool
    @Environment(APIClient.self) private var api
    @State private var slackOpen = false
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
                        Text("Viewing as").foregroundStyle(.secondary)
                        Menu {
                            Picker("Viewing as", selection: Binding(get: { selected }, set: { source = $0 })) {
                                if reader { Text("You").tag("") }
                                ForEach(sessions) { session in
                                    Text("\(session.title) · \(shortMoteKey(session.address))").tag(session.id)
                                }
                            }
                            Divider()
                            Button("Your profile", systemImage: "person.crop.circle") { readerOpen = true }
                            Button("Agent sessions", systemImage: "person.2") { sessionsOpen = true }
                        } label: {
                            HStack(spacing: Spacing.xs) {
                                Text(sessions.first { $0.id == selected }?.title ?? "You")
                                    .lineLimit(1)
                                Image(systemName: "chevron.down").font(.caption2.bold())
                            }
                            .fontWeight(.semibold)
                            .frame(minHeight: 44)
                        }
                        if selected.isEmpty, channel.personalPost == true, let address = directory.reader?.address {
                            Spacer()
                            Button("Slack") { slackOpen = true }
                                .buttonStyle(.bordered)
                                .buttonBorderShape(.capsule)
                                .sheet(isPresented: $slackOpen) {
                                    BoardSlackView(destination: SlackDestination(
                                        board: channel, directory: directory, address: address,
                                        posted: { revision += 1 }
                                    ))
                                }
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
                MotePostConversation(directory: directory, request: request, revision: revision)
                    .padding(.leading, embedded ? Spacing.l : 0)
                    .id(request)
            } else {
                ContentUnavailableView {
                    Label("Enrollment required", systemImage: "lock")
                } description: {
                    Text("Import the board owner’s signed roster for your profile or an agent session with access to this channel.")
                } actions: {
                    Button("Your profile") { readerOpen = true }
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

/// On iPad the thread sits beside the feed. Narrow screens keep the same
/// thread in a sheet. Drafts stay local to this channel and signing identity.
private struct MotePostConversation: View {
    let directory: MotePostDirectory
    let request: MotePostRequest
    let revision: Int
    @State private var selected: MotePostThread?
    @State private var drafts = MotePostDrafts()

    var body: some View {
        GeometryReader { proxy in
            let sideBySide = proxy.size.width >= 740
            HStack(spacing: 0) {
                MotePostTimeline(directory: directory, request: request, revision: revision,
                                 drafts: drafts, openThread: { selected = $0 },
                                 covered: !sideBySide && selected != nil)
                if sideBySide, let selected {
                    Divider()
                    threadPane(selected)
                        .padding(.leading, Spacing.m)
                        .frame(width: min(490, proxy.size.width * 0.47))
                }
            }
            .sheet(item: Binding(get: { sideBySide ? nil : selected },
                                 set: { if !sideBySide { selected = $0 } })) { item in
                threadPane(item)
                    .presentationDragIndicator(.visible)
                    .padding(.top, Spacing.m)
            }
        }
    }

    private func threadPane(_ item: MotePostThread) -> some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Thread").font(.headline)
                    Text("#" + request.channel.channel).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button("Done") { selected = nil }.frame(minHeight: 44)
            }
            .padding(.horizontal, Spacing.l)
            .padding(.vertical, Spacing.s)
            Divider()
            MotePostTimeline(directory: directory, request: request, thread: item, revision: revision, drafts: drafts)
                .id(item.id)
        }
        .background(Surface.page)
    }
}

@Observable
private final class MotePostDrafts {
    var text: [String: String] = [:]
    var pending = Set<String>()
    var uncertain = Set<String>()
}

private struct MotePostTimeline: View {
    let directory: MotePostDirectory
    let request: MotePostRequest
    var thread: MotePostThread? = nil
    var revision = 0
    var drafts = MotePostDrafts()
    var openThread: ((MotePostThread) -> Void)?
    var covered = false

    @Environment(\.scenePhase) private var scenePhase
    @Environment(APIClient.self) private var api
    @State private var search = ""
    @State private var query = ""
    @State private var feed: MotePostFeed?
    @State private var error: Error?
    @State private var detail: MotePostPost?
    @State private var cursors: [String] = []
    @State private var generation = 0
    @State private var searchError: String?
    @State private var stale = false
    @State private var loading = false
    @State private var loadingOlder = false
    @State private var pinned = true
    @State private var jumpRequest = 0
    @State private var headIndex = 0

    private var mentions: BoardMentions { BoardMentions(directory: directory, channel: request.channel) }
    private var draftKey: String { thread?.id ?? "channel" }
    private var sending: Bool { drafts.pending.contains(draftKey) }
    private var uncertain: Bool { drafts.uncertain.contains(draftKey) }
    private var mayPost: Bool { request.source == nil && request.channel.personalPost == true }
    private var live: Bool {
        scenePhase == .active && !covered && detail == nil && cursors.isEmpty && query.isEmpty && feed != nil
    }

    private var topics: Bool { request.view == "topics" && thread == nil }
    private var opening: MotePostPost? {
        guard let thread else { return nil }
        return thread.opening ?? feed?.posts.first { $0.id == thread.id }
    }

    var body: some View {
        VStack(spacing: 0) {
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
                .padding(.horizontal, Spacing.l)
                .padding(.vertical, Spacing.s)
                .onChange(of: search) { _, value in
                    if value.isEmpty, !query.isEmpty { query = ""; cursors = [] }
                }
            }
            if stale {
                Label("Updates paused. Pull to refresh.", systemImage: "wifi.exclamationmark")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let error {
                ErrorRow(error: error, what: "posts") { Task { await load() } }
                    .frame(maxHeight: .infinity)
            } else if let feed {
                if topics {
                    List { messages(feed) }
                        .listStyle(.plain)
                        .scrollContentBackground(.hidden)
                } else {
                    chat(feed)
                }
            } else {
                List { SkeletonRows() }.listStyle(.plain).scrollContentBackground(.hidden)
            }
            if mayPost, let address = directory.reader?.address, feed != nil {
                MotePostComposer(
                    channel: request.channel, mentions: mentions, replying: thread != nil,
                    draft: Binding(get: { drafts.text[draftKey, default: ""] },
                                   set: { drafts.text[draftKey] = $0 }),
                    sending: sending, uncertain: uncertain,
                    send: { Task { await send(address: address) } },
                    checkDelivery: {
                        Task {
                            await load(quiet: true)
                            if !stale, feed != nil { drafts.uncertain.remove(draftKey) }
                        }
                    }
                )
            }
        }
        .background(Surface.page)
        .scrollDismissesKeyboard(.immediately)
        .task(id: [query] + cursors) { await load() }
        .onChange(of: revision) { _, _ in Task { await load(quiet: feed != nil) } }
        .task(id: live) {
            guard live else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(thread == nil ? 12 : 6)) }
                catch { return }
                guard live, !Task.isCancelled else { return }
                if !loading && !sending { await load(quiet: true) }
            }
        }
        .refreshable { await load(quiet: feed != nil) }
        .errorToast($searchError)
        .sheet(item: $detail) { post in
            MotePostDetails(post: post, channel: request.channel, directory: directory)
        }
    }

    private func chat(_ feed: MotePostFeed) -> some View {
        TranscriptScroll(pinned: $pinned, jumpRequest: jumpRequest, headKey: headIndex) {
            VStack(alignment: .leading, spacing: 0) {
                if let opening {
                    message(opening, replies: nil)
                        .padding(.horizontal, Spacing.l)
                        .background(AppTheme.accent.opacity(0.07))
                }
                if let next = feed.next {
                    Button {
                        Task { await load(quiet: true, older: next) }
                    } label: {
                        HStack {
                            if loadingOlder { ProgressView().controlSize(.small) }
                            Label("Load earlier messages", systemImage: "arrow.up")
                        }
                        .font(.footnote.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .disabled(loading || sending)
                    .onGeometryChange(for: Bool.self) { geometry in
                        geometry.frame(in: .scrollView).minY >= -80
                    } action: { nearStart in
                        guard nearStart, !pinned, !loading, !sending else { return }
                        Task { await load(quiet: true, older: next) }
                    }
                }
                messages(feed)
            }
            .frame(maxWidth: TranscriptMetrics.readableWidth)
            .frame(maxWidth: .infinity)
        }
        .accessibilityIdentifier(thread == nil ? "board-chat" : "board-thread")
        .overlay(alignment: .bottomTrailing) {
            if !pinned {
                Button { jumpRequest += 1 } label: {
                    Image(systemName: "arrow.down")
                        .font(.body.weight(.semibold))
                        .frame(width: 44, height: 44)
                        .floatingGlass(in: Circle())
                        .overlay(Circle().strokeBorder(Surface.border, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .padding(Spacing.m)
                .accessibilityLabel("Jump to latest")
            }
        }
    }

    @ViewBuilder
    private func messages(_ feed: MotePostFeed) -> some View {
        let posts = feed.timeline(topics: topics, excluding: thread?.id)
        if posts.isEmpty {
            EmptyState(title: emptyTitle, systemImage: query.isEmpty ? "bubble.left.and.bubble.right" : "magnifyingglass",
                       message: query.isEmpty ? nil : "Try another phrase or clear your search.")
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
        ForEach(Array(posts.enumerated()), id: \.element.id) { index, post in
            if topics {
                message(post, replies: feed.replies?[post.id])
                    .listRowBackground(Surface.card)
            } else {
                let date = Date(timeIntervalSince1970: post.created)
                let newDay = index == 0 || !Calendar.current.isDate(date, inSameDayAs: Date(timeIntervalSince1970: posts[index - 1].created))
                VStack(alignment: .leading, spacing: 0) {
                    if thread != nil && index == 0 {
                        Label("Replies", systemImage: "bubble.left.and.bubble.right")
                            .font(.sectionHeader).foregroundStyle(AppTheme.secondaryText)
                            .padding(.vertical, Spacing.m)
                    } else if newDay {
                        Text(date.dayHeader)
                            .font(.sectionHeader).foregroundStyle(AppTheme.secondaryText)
                            .padding(.vertical, Spacing.m)
                    }
                    message(post, replies: feed.replies?[post.id])
                    Divider().padding(.leading, 48)
                }
                .padding(.horizontal, Spacing.l)
                .id(headIndex + index)
            }
        }
        if topics && (!cursors.isEmpty || feed.next != nil) {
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
        let parentID = post.body.replyTo ?? post.id
        let parent = feed?.posts.first { $0.id == parentID }
        let destination = MotePostThread(id: parentID, opening: parent)
        return HStack(alignment: .top, spacing: Spacing.m) {
            Button { detail = post } label: { MotePostMark(address: post.from) }
                .buttonStyle(.plain)
                .accessibilityLabel("Signature details for \(author)")
            VStack(alignment: .leading, spacing: Spacing.xs) {
                HStack(alignment: .firstTextBaseline, spacing: Spacing.xs) {
                    Text(author).font(.subheadline.weight(.semibold)).lineLimit(2)
                    Image(systemName: "checkmark.shield.fill").font(.caption).foregroundStyle(Tone.success.color)
                        .accessibilityLabel("Verified sender")
                    Spacer(minLength: 0)
                    Text(date.formatted(date: topics || post.id == thread?.id ? .abbreviated : .omitted, time: .shortened))
                        .font(.caption).foregroundStyle(.secondary)
                    Button { detail = post } label: { Image(systemName: "info.circle") }
                        .buttonStyle(.borderless).foregroundStyle(.secondary)
                        .accessibilityLabel("Signature details")
                }
                if author != shortMoteKey(post.from) {
                    Text(shortMoteKey(post.from)).font(.monoCaption).foregroundStyle(.secondary)
                }
                if let sender = post.body.replyTo, thread == nil {
                    Label("In reply to " + (parent.map { directory.name(for: $0.from) } ?? shortMoteKey(sender)),
                          systemImage: "arrowshape.turn.up.left")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let text = post.body.text {
                    Text(mentions.formatted(text))
                        .font(.body).fixedSize(horizontal: false, vertical: true)
                        .padding(.top, Spacing.xs)
                }
                if post.body.data != nil || post.body.parts?.isEmpty == false {
                    Button("View structured content", systemImage: "curlybraces") { detail = post }
                        .font(.subheadline).buttonStyle(.borderless)
                }
                if let openThread {
                    Button { openThread(destination) } label: {
                        Label(replies.map { $0 == 1 ? "1 reply" : "\($0) replies" } ?? (mayPost ? "Reply" : "Open thread"),
                              systemImage: "bubble.left.and.bubble.right")
                            .font(.footnote.weight(.semibold))
                            .padding(.horizontal, Spacing.row).padding(.vertical, Spacing.s)
                            .background(AppTheme.accent.opacity(0.09), in: Capsule())
                            .frame(minHeight: 44)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityHint("Open the conversation thread")
                }
            }
        }
        .padding(.vertical, Spacing.s)
        .contentShape(Rectangle())
        .onTapGesture { openThread?(destination) }
        .contextMenu {
            if let text = post.body.text {
                Button("Copy message", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
            }
            Button("Signature details", systemImage: "checkmark.shield") { detail = post }
        }
    }

    private func send(address: String) async {
        guard !sending, !uncertain, let text = drafts.text[draftKey],
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        drafts.pending.insert(draftKey)
        defer { drafts.pending.remove(draftKey) }
        do {
            try await api.publishMotePost(channel: request.channel, address: address, text: text, replyTo: thread?.id)
            drafts.text[draftKey] = nil
            search = ""
            let unchanged = query.isEmpty && cursors.isEmpty
            query = ""
            cursors = []
            if unchanged {
                await load(quiet: true)
                jumpRequest += 1
            }
        } catch {
            drafts.uncertain.insert(draftKey)
        }
    }

    private func load(quiet: Bool = false, older: String? = nil) async {
        if let older, loading || sending || feed?.next != older { return }
        generation += 1
        let ticket = generation
        loading = true
        loadingOlder = older != nil
        defer { if ticket == generation { loading = false; loadingOlder = false } }
        error = nil
        if !quiet {
            feed = nil
            pinned = true
            headIndex = 0
        }
        func fetch(_ cursor: String?) async throws -> MotePostFeed {
            try await api.motePostFeed(
                channelId: request.channel.id, group: request.channel.group, sessionId: request.source,
                view: topics ? "topics" : "chat", search: query, thread: thread?.id, before: cursor
            )
        }
        do {
            var page = try await fetch(older ?? cursors.last)
            guard !Task.isCancelled, ticket == generation else { return }
            if !topics, let feed {
                if older != nil {
                    page = feed.appendingHistory(page)
                    // Stable absolute row positions let TranscriptScroll restore
                    // the same visible message after history lands above it.
                    headIndex -= page.posts.count - feed.posts.count
                } else if !feed.posts.isEmpty {
                    // More than one page may have arrived while backgrounded.
                    // Fill any gap before joining the live edge to loaded history.
                    let known = Set(feed.posts.map(\.id))
                    var visited = Set<String>()
                    while let cursor = page.next, !page.posts.contains(where: { known.contains($0.id) }) {
                        guard visited.insert(cursor).inserted else { return }
                        let more = try await fetch(cursor)
                        guard !Task.isCancelled, ticket == generation else { return }
                        page = page.appendingHistory(more)
                    }
                    if page.next != nil { page = page.appendingHistory(feed) }
                }
            }
            stale = false
            if feed != page { feed = page }
        } catch {
            guard ticket == generation, !ErrorText.isCancellation(error) else { return }
            if quiet, let apiError = error as? APIError, apiError.status == 0 || apiError.status >= 500 {
                stale = true
                return
            }
            stale = false
            feed = nil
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
                Text("Latest 20 posts per channel · \(batch.count) of \(enrolled.count) channels · Your profile")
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
