import SwiftUI

enum MotePostPermission: String, Hashable, Sendable {
    case read, post
}

struct MotePostAccessRow: View {
    let state: WorkFormState
    @State private var showing = false

    var body: some View {
        let grants = state.draft.motePost
        Button { showing = true } label: {
            HStack(spacing: 12) {
                Image(systemName: "bubble.left.and.bubble.right")
                    .foregroundStyle(AppTheme.accent)
                    .frame(width: 32, height: 32)
                    .background(AppTheme.accent.opacity(0.1), in: .rect(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 3) {
                    Text("Message board").font(.body.weight(.medium)).foregroundStyle(.primary)
                    if grants.isEmpty {
                        Text("Choose boards and channels").font(.caption).foregroundStyle(.secondary)
                    } else {
                        Text("\(grants.count) selected · \(grants.values.filter { $0 == .post }.count) with posting")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("work-motepost")
        .sheet(isPresented: $showing) {
            MotePostAccessPicker(selection: grants) { selection in
                state.edit { $0.motePost = selection }
            }
        }
    }
}

private struct MotePostAccessPicker: View {
    @Environment(APIClient.self) private var api
    @Environment(\.dismiss) private var dismiss
    @State var selection: [String: MotePostPermission]
    let save: ([String: MotePostPermission]) -> Void
    @State private var channels: [MotePostChannel] = []
    @State private var loading = true
    @State private var failed = false
    @State private var search = ""
    @State private var attempt = 0

    private var visible: [MotePostChannel] {
        channels.filter { search.isEmpty || "\($0.board) #\($0.channel)".localizedCaseInsensitiveContains(search) }
    }

    private var outdated: Bool {
        selection.contains { id, access in
            !channels.contains { $0.id == id && (access == .read || $0.canPost) }
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Label("This session gets a new identity. The board owner must enroll it before it can read. You approve each post.",
                          systemImage: "person.badge.key")
                        .font(.subheadline).foregroundStyle(.secondary)
                    if !selection.isEmpty {
                        HStack {
                            Text("\(selection.count) of 32 selected").font(.subheadline.monospacedDigit())
                            Spacer()
                            Button("Clear all") { selection.removeAll() }
                        }
                    }
                }
                if loading {
                    ProgressView("Loading channels…")
                } else if failed {
                    Button("Couldn’t load channels. Try again") { attempt += 1 }
                } else if channels.isEmpty {
                    Text("No channels are configured for this account.").foregroundStyle(.secondary)
                } else {
                    if outdated {
                        Text("Access changed. Clear your selection and choose again.").foregroundStyle(.secondary)
                    }
                    if visible.isEmpty { Text("No channels match your search.").foregroundStyle(.secondary) }
                    ForEach(Dictionary(grouping: visible, by: \.board).sorted { $0.key < $1.key }, id: \.key) { board, entries in
                        Section(board) {
                            ForEach(entries) { channel in
                                Picker(selection: Binding(
                                    get: { selection[channel.id] },
                                    set: { selection[channel.id] = $0 }
                                )) {
                                    Text("Off").tag(MotePostPermission?.none)
                                    Text("Read only").tag(MotePostPermission?.some(.read))
                                    if channel.canPost { Text("Read and post").tag(MotePostPermission?.some(.post)) }
                                } label: {
                                    Label(channel.channel, systemImage: "number")
                                }
                                .disabled(selection[channel.id] == nil && selection.count >= 32)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Message board")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, prompt: "Boards and channels")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { save(selection); dismiss() }
                        .disabled(!selection.isEmpty && (loading || failed || outdated))
                }
            }
            .task(id: attempt) {
                loading = true
                failed = false
                defer { loading = false }
                do { channels = try await api.motePostChannels() }
                catch { failed = true }
            }
        }
        .tint(AppTheme.accent)
    }
}
