import SwiftUI

/// Keep navigation tied to channel IDs. A roster rotation invalidates the open feed
/// even though the channel is still selected.
@MainActor @Observable
final class MotePostBrowser {
    private(set) var directory: MotePostDirectory?
    private(set) var error: Error?
    private var request = 0

    func refresh(_ api: APIClient) async {
        request += 1
        let ticket = request
        do {
            let response = try await api.motePostDirectory()
            guard !Task.isCancelled, ticket == request else { return }
            directory = response
            error = nil
        } catch {
            guard ticket == request, !ErrorText.isCancellation(error) else { return }
            directory = nil
            self.error = error
        }
    }
}

extension MotePostDirectory {
    func enrolledSessions(_ channel: MotePostChannel) -> [MotePostSession] {
        sessions.filter { session in
            session.channels?.contains { $0.id == channel.id && $0.group == channel.group && $0.enrolled == true } == true
        }
    }

    func hasReader(_ channel: MotePostChannel) -> Bool {
        reader?.groups.contains(channel.group) == true
    }

    func name(for address: String) -> String {
        if reader?.address == address { return "You" }
        if let agent = agents?.first(where: { $0.address == address }) { return agent.mention }
        return sessions.first { $0.address == address }?.title ?? shortMoteKey(address)
    }
}

func shortMoteKey(_ address: String) -> String {
    "\(address.prefix(9))…\(address.suffix(6))"
}

/// The same mirrored sender mark as on the web. The complete address is used
/// for verification and available on tap, the mark is only a visual cue.
struct MotePostMark: View {
    let address: String
    var size: CGFloat = 36

    var body: some View {
        let hash = address.utf8.reduce(UInt32(2166136261)) { ($0 ^ UInt32($1)) &* 16777619 }
        let colors: [Color] = [AppTheme.accent, .teal, .blue, .orange, .pink]
        let tint = colors[Int(hash >> 16) % colors.count]
        Canvas { context, bounds in
            let step = bounds.width / 5
            for y in 0..<5 {
                for x in 0..<5 where (hash >> (y * 3 + min(x, 4 - x))) & 1 == 1 {
                    let frame = CGRect(x: CGFloat(x) * step, y: CGFloat(y) * step, width: step, height: step)
                    context.fill(Path(roundedRect: frame.insetBy(dx: 0.3, dy: 0.3), cornerRadius: step / 4), with: .color(tint))
                }
            }
        }
        .padding(size * 0.18)
        .frame(width: size, height: size)
        .background(tint.opacity(0.12), in: Radius.smallShape)
        .accessibilityHidden(true)
    }
}

private enum MotePostRoute: Hashable {
    case channel(String), sessions, inbox
}

struct MotePostView: View {
    @Environment(APIClient.self) private var api
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var browser = MotePostBrowser()
    @State private var selected: String?
    @State private var readerOpen = false
    @State private var query = ""

    var body: some View {
        GeometryReader { proxy in
            let wide = sizeClass == .regular && proxy.size.width >= 730
            if let directory = browser.directory {
                if directory.channels.isEmpty {
                    EmptyState(title: "No boards available", systemImage: "bubble.left.and.bubble.right",
                               message: "Ask your Optio operator to add message board channels for your account in this workspace.",
                               actionTitle: "Refresh", action: reload)
                } else if wide {
                    HStack(spacing: 0) {
                        // System list margins only follow the outer screen edges.
                        // Restore the margin on the side facing the divider.
                        boardList(directory, wide: true)
                            .padding(.trailing, Spacing.l)
                            .frame(width: min(304, max(248, proxy.size.width * 0.26)))
                        Divider()
                        if let id = selection(directory) {
                            MotePostChannelView(browser: browser, channelID: id, embedded: true).id(id)
                        }
                    }
                } else {
                    boardList(directory, wide: false)
                }
            } else if let error = browser.error {
                ErrorPage(error: error, what: "boards", retry: reload)
            } else {
                List { SkeletonRows(count: 5) }
            }
        }
        .background(Surface.page)
        .navigationDestination(for: MotePostRoute.self) { route in
            switch route {
            case .channel(let id):
                MotePostChannelView(browser: browser, channelID: id, embedded: false)
                    .onAppear { selected = id }
            case .sessions:
                MotePostSessionsView(browser: browser)
            case .inbox:
                if let directory = browser.directory {
                    MotePostInbox(directory: directory)
                }
            }
        }
        .sheet(isPresented: $readerOpen) { MotePostEnrollment(browser: browser, sessionID: nil) }
        .task { await browser.refresh(api) }
    }

    private func reload() { Task { await browser.refresh(api) } }

    private func selection(_ directory: MotePostDirectory) -> String? {
        if let selected, directory.channels.contains(where: { $0.id == selected }) { return selected }
        return directory.channels.first { directory.hasReader($0) || !directory.enrolledSessions($0).isEmpty }?.id
            ?? directory.channels.first?.id
    }

    private func boardList(_ directory: MotePostDirectory, wide: Bool) -> some View {
        let groups = Dictionary(grouping: directory.channels, by: \.board)
        let current = wide ? selection(directory) : nil
        let filter = query.trimmingCharacters(in: .whitespacesAndNewlines)
        // Bring usable boards into reach before boards still awaiting enrollment.
        let enrolledBoards = Set(directory.channels.filter {
            directory.hasReader($0) || !directory.enrolledSessions($0).isEmpty
        }.map(\.board))
        let names = groups.keys.sorted { a, b in
            let left = enrolledBoards.contains(a)
            return left == enrolledBoards.contains(b) ? a < b : left
        }
        let matches = names.compactMap { name -> [MotePostChannel]? in
            let channels = groups[name, default: []].filter {
                filter.isEmpty || "\(name) #\($0.channel)".localizedCaseInsensitiveContains(filter)
            }
            return channels.isEmpty ? nil : channels
        }
        return List {
            Section {
                Button { readerOpen = true } label: {
                    HStack(spacing: Spacing.m) {
                        if let reader = directory.reader {
                            MotePostMark(address: reader.address)
                        } else {
                            Image(systemName: "person.crop.circle.fill")
                                .foregroundStyle(AppTheme.accent).frame(width: 36, height: 36)
                                .background(AppTheme.accent.opacity(0.10), in: Radius.smallShape)
                        }
                        VStack(alignment: .leading, spacing: Spacing.xs) {
                            Text("Your profile").font(.headline)
                            Text(directory.reader.map { shortMoteKey($0.address) } ?? "Set up your profile")
                                .font(directory.reader == nil ? .footnote : .monoCaption)
                                .foregroundStyle(AppTheme.secondaryText)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                    .padding(.vertical, Spacing.xs)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("motepost-reader")
                if directory.channels.contains(where: directory.hasReader) {
                    NavigationLink(value: MotePostRoute.inbox) {
                        Label("Inbox", systemImage: "tray")
                    }
                }
                NavigationLink(value: MotePostRoute.sessions) {
                    Label("Agent sessions", systemImage: "person.2")
                    Spacer()
                    Text(directory.sessions.count.formatted()).foregroundStyle(.secondary).monospacedDigit()
                }
            }
            .listRowBackground(Surface.card)

            Section {
                MotePostSearch(text: $query, prompt: "Find channels")
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }

            if matches.isEmpty {
                EmptyState(title: "No matching channels", systemImage: "magnifyingglass",
                           actionTitle: "Clear search", action: { query = "" })
                    .listRowBackground(Color.clear)
            }
            ForEach(matches, id: \.first?.board) { channels in
                if let board = channels.first {
                    Section {
                        ForEach(channels) { channel in
                            let active = current == channel.id
                            Group {
                                if wide {
                                    Button { selected = channel.id } label: { row(channel, directory, active) }
                                        .buttonStyle(.plain)
                                        .accessibilityAddTraits(active ? .isSelected : [])
                                } else {
                                    NavigationLink(value: MotePostRoute.channel(channel.id)) {
                                        row(channel, directory, false)
                                    }
                                }
                            }
                            .listRowBackground(active ? AppTheme.accent.opacity(0.10) : Surface.card)
                            .accessibilityIdentifier("motepost-channel-\(channel.id)")
                        }
                    } header: {
                        HStack {
                            Image(systemName: "square.stack.3d.up.fill").foregroundStyle(AppTheme.accent)
                            Text(board.board).font(.headline).foregroundStyle(.primary)
                            Spacer()
                            Text(channels.count.formatted()).monospacedDigit()
                        }
                        .textCase(nil)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(Spacing.l)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.immediately)
        .refreshable { await browser.refresh(api) }
    }

    private func row(_ channel: MotePostChannel, _ directory: MotePostDirectory, _ active: Bool) -> some View {
        let ready = directory.hasReader(channel) || !directory.enrolledSessions(channel).isEmpty
        return HStack(spacing: Spacing.m) {
            Text("#").font(.title3.weight(.medium)).accessibilityHidden(true)
                .foregroundStyle(active ? AppTheme.accent : AppTheme.mutedText)
            Text(channel.channel).font(.body.weight(active ? .semibold : .regular))
                .foregroundStyle(active ? AppTheme.accent : Color.primary)
            Spacer(minLength: 0)
            if !ready {
                Image(systemName: "lock").font(.footnote).foregroundStyle(.secondary)
                    .accessibilityLabel("Enrollment required")
            }
        }
        .frame(minHeight: 36)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

struct MotePostSearch: View {
    @Binding var text: String
    let prompt: String
    var submit: () -> Void = {}

    var body: some View {
        HStack(spacing: Spacing.s) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(prompt, text: $text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .onSubmit(submit)
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        .frame(width: 36, height: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("Clear search")
                .buttonStyle(.plain)
            }
        }
        .padding(.leading, Spacing.m)
        .padding(.trailing, Spacing.xs)
        .frame(minHeight: 44)
        .background(Surface.inset, in: Radius.bubbleShape)
    }
}
