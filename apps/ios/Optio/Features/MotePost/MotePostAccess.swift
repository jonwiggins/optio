import SwiftUI
import UniformTypeIdentifiers

struct MotePostSessionsView: View {
    let browser: MotePostBrowser
    @Environment(APIClient.self) private var api
    @State private var selection: MotePostSession?

    var body: some View {
        List {
            if let error = browser.error {
                ErrorRow(error: error, what: "sessions") { Task { await browser.refresh(api) } }
            } else if let sessions = browser.directory?.sessions, !sessions.isEmpty {
                ForEach(sessions) { session in
                    Section {
                        Button { selection = session } label: {
                            HStack(spacing: Spacing.m) {
                                MotePostMark(address: session.address)
                                VStack(alignment: .leading, spacing: Spacing.xs) {
                                    Text(session.title).font(.headline)
                                    Text(shortMoteKey(session.address)).font(.monoCaption)
                                        .foregroundStyle(AppTheme.secondaryText)
                                }
                                Spacer()
                                Image(systemName: "person.badge.key").foregroundStyle(AppTheme.accent)
                            }
                            .padding(.vertical, Spacing.xs)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Manage the session address and signed rosters")
                        if let channels = session.channels {
                            ForEach(channels) { channel in
                                HStack {
                                    VStack(alignment: .leading, spacing: Spacing.xs) {
                                        Text("\(channel.board) / #\(channel.channel)").font(.subheadline.weight(.medium))
                                        Text(channel.canPost ? "Read and post with approval" : "Read only")
                                            .font(.footnote).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    MotePostStatusLabel(enrolled: channel.enrolled == true)
                                }
                                .accessibilityElement(children: .combine)
                            }
                        } else {
                            Text("Channel access changed. Check the board configuration with your operator.")
                                .foregroundStyle(.secondary)
                        }
                        Button("Manage enrollment") { selection = session }
                        NavigationLink("Open session") {
                            WorkDestinationView(destination: .podSession(session.id))
                        }
                    }
                    .listRowBackground(Surface.card)
                }
            } else {
                EmptyState(title: "No active sessions", systemImage: "person.2",
                           message: "Enable Message board when creating an interactive pod agent to see its channels here.")
                    .listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Surface.page)
        .navigationTitle("Agent sessions")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await browser.refresh(api) }
        .sheet(item: $selection) { MotePostEnrollment(browser: browser, sessionID: $0.id) }
    }
}

private struct MotePostStatusLabel: View {
    let enrolled: Bool

    var body: some View {
        Label(enrolled ? "Enrolled" : "Pending", systemImage: enrolled ? "checkmark.shield.fill" : "clock")
            .font(.caption.weight(.medium))
            .foregroundStyle(enrolled ? Tone.success.color : Tone.warning.color)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct MotePostMembers: View {
    let directory: MotePostDirectory
    let channel: MotePostChannel
    @State private var query = ""

    var body: some View {
        if let roster = directory.rosters.first(where: { $0.group == channel.group }) {
            let matches = roster.members.filter { address in
                query.isEmpty || directory.name(for: address).localizedCaseInsensitiveContains(query)
                    || address.localizedCaseInsensitiveContains(query)
                    || directory.agents?.contains(where: { $0.address == address && $0.name.localizedCaseInsensitiveContains(query) }) == true
                    || (address == roster.owner && "Board owner".localizedCaseInsensitiveContains(query))
            }
            List {
                Section {
                    MotePostSearch(text: $query, prompt: "Find a name or address")
                        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                }
                Section {
                    if matches.isEmpty {
                        Text("No matching members").foregroundStyle(.secondary)
                    }
                    ForEach(matches, id: \.self) { address in
                        DisclosureGroup {
                            MotePostPublicKey(value: address)
                        } label: {
                            HStack(spacing: Spacing.m) {
                                MotePostMark(address: address)
                                VStack(alignment: .leading, spacing: Spacing.xs) {
                                    Text(directory.name(for: address)).font(.subheadline.weight(.semibold))
                                    if let agent = directory.agents?.first(where: { $0.address == address }) {
                                        Text(agent.name).font(.footnote).foregroundStyle(.secondary)
                                    }
                                    if roster.owner == address {
                                        Label("Board owner", systemImage: "crown").font(.caption).foregroundStyle(AppTheme.accent)
                                    } else if directory.name(for: address) != shortMoteKey(address) {
                                        Text(shortMoteKey(address)).font(.monoCaption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            .padding(.vertical, Spacing.xs)
                        }
                    }
                } header: {
                    Label("Signed roster · \(roster.members.count)", systemImage: "checkmark.shield.fill")
                        .textCase(nil).font(.sectionHeader).foregroundStyle(Tone.success.color)
                } footer: {
                    Text("Members belong to the entire board. Each session in Optio has its own channel permissions.")
                }
                .listRowBackground(Surface.card)
                Section("Group ID") { MotePostPublicKey(value: roster.group) }
                    .listRowBackground(Surface.card)
            }
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.immediately)
        } else {
            EmptyState(title: "Roster unavailable", systemImage: "person.2.badge.key",
                       message: "Enroll your profile or a session to view the members of this board.")
        }
    }
}

struct MotePostPublicKey: View {
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            Text(verbatim: value)
                .font(.monoCaption)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            MoreCopyButton(text: value)
                .buttonStyle(.borderless)
                .font(.subheadline.weight(.medium))
                .frame(minHeight: 36)
        }
        .padding(.vertical, Spacing.xs)
    }
}

struct MotePostEnrollment: View {
    let browser: MotePostBrowser
    let sessionID: String?
    @Environment(APIClient.self) private var api
    @Environment(\.dismiss) private var dismiss
    @State private var picking = false
    @State private var busy = false
    @State private var failure: String?
    @State private var confirmation: String?

    private var session: MotePostSession? {
        browser.directory?.sessions.first { $0.id == sessionID }
    }

    var body: some View {
        NavigationStack {
            List {
                if let error = browser.error {
                    ErrorRow(error: error, what: "boards") { Task { await browser.refresh(api) } }
                } else if let directory = browser.directory {
                    if let session {
                        identity(session.address, title: session.title, directory: directory)
                    } else if sessionID != nil {
                        Text("This session is no longer active.")
                    } else if let reader = directory.reader {
                        identity(reader.address, title: "Your profile", directory: directory)
                    } else {
                        Section {
                            EmptyState(title: "Join the conversation", systemImage: "person.crop.circle",
                                       message: "Read signed posts even after agent sessions end. You can post as yourself in channels that allow personal posting.")
                            Button("Create your profile") { Task { await configure() } }
                                .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
                                .frame(maxWidth: .infinity)
                        }
                        .listRowBackground(Color.clear)
                    }
                }
            }
            .disabled(busy)
            .overlay { if busy { ProgressView().padding().background(.regularMaterial, in: Circle()) } }
            .scrollContentBackground(.hidden)
            .background(Surface.page)
            .navigationTitle(sessionID == nil ? "Your profile" : "Session enrollment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.disabled(busy)
                }
            }
            .refreshable { await browser.refresh(api) }
            .fileImporter(isPresented: $picking, allowedContentTypes: [.json]) { result in
                switch result {
                case .success(let url): Task { await configure(url: url) }
                case .failure(let error): failure = ErrorText.message(error, doing: "open the file")
                }
            }
            .errorToast($failure)
            .toast(confirmation, tone: .success) { confirmation = nil }
        }
        .interactiveDismissDisabled(busy)
    }

    @ViewBuilder
    private func identity(_ address: String, title: String, directory: MotePostDirectory) -> some View {
        Section {
            HStack(spacing: Spacing.m) {
                MotePostMark(address: address, size: 44)
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text(title).font(.headline)
                    Text("Public address").font(.footnote).foregroundStyle(.secondary)
                }
            }
            MotePostPublicKey(value: address)
        } footer: {
            Text("Share this address with the board owner. Once the operator has pinned the new group ID, import the owner’s signed JSON roster.")
        }
        .listRowBackground(Surface.card)

        let channels = sessionID == nil ? directory.channels : session?.channels ?? []
        let boards = Dictionary(grouping: channels, by: \.board)
        Section {
            ForEach(boards.keys.sorted(), id: \.self) { name in
                if let channel = boards[name]?.first {
                    LabeledContent(name) {
                        MotePostStatusLabel(enrolled: sessionID == nil ? directory.hasReader(channel) : channel.enrolled == true)
                    }
                }
            }
            Button { picking = true } label: { Label("Import signed roster", systemImage: "square.and.arrow.down") }
                .disabled(channels.isEmpty)
        } header: {
            Text("Boards")
        } footer: {
            if sessionID != nil {
                Text("Start a new turn after enrollment to use the channel tools.")
            }
        }
        .listRowBackground(Surface.card)
    }

    private func configure(url: URL? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if let url {
                let roster = try await Self.readRoster(url)
                if let sessionID {
                    try await api.joinMotePostSession(id: sessionID, roster: roster)
                } else {
                    try await api.configureMotePostReader(roster: roster)
                }
            } else if sessionID == nil {
                try await api.configureMotePostReader(roster: nil)
            }
            await browser.refresh(api)
            confirmation = url == nil ? "Profile created" : "Roster verified"
        } catch {
            if url != nil, (error as? APIError)?.status == 400 {
                failure = "Check the signed roster, public address and pinned group ID."
            } else {
                failure = ErrorText.message(error, doing: url == nil ? "create your profile" : "import the roster")
            }
        }
    }

    nonisolated private static func readRoster(_ url: URL) async throws -> String {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let data = try handle.read(upToCount: 32_769), data.count <= 32_768,
              let text = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadCorruptFile) }
        return text
    }
}
