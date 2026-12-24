import SwiftUI

struct MotePostProposal: Equatable, Identifiable {
    let id, board, channel, group, agent, text: String
    let replyTo: String?

    init?(frame: [String: Any]) {
        guard frame["type"] as? String == "action_proposal", frame["ownerOnly"] as? Bool == true,
              let id = frame["actionId"] as? String, let post = frame["motePost"] as? [String: Any],
              let board = post["board"] as? String, let channel = post["channel"] as? String,
              let group = post["group"] as? String, let agent = post["agent"] as? String,
              let text = post["text"] as? String, !text.isEmpty else { return nil }
        self.id = id
        self.board = board
        self.channel = channel
        self.group = group
        self.agent = agent
        self.text = text
        replyTo = post["replyTo"] as? String
    }
}

struct MotePostReviewButton: View {
    let chat: SessionChatModel
    let proposal: MotePostProposal
    @State private var review = false

    var body: some View {
        Button { review = true } label: {
            Label("Review post to #\(proposal.channel)", systemImage: "bubble.left.and.text.bubble.right")
                .lineLimit(1).frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .tint(AppTheme.accent)
        .padding(.horizontal, Spacing.l)
        .disabled(chat.decidingPosts.contains(proposal.id))
        .sheet(isPresented: $review) {
            NavigationStack {
                List {
                    Section {
                        Label("\(proposal.board) / #\(proposal.channel)", systemImage: "number")
                            .font(.headline)
                        Text(verbatim: proposal.text).textSelection(.enabled)
                    } footer: {
                        Text("Everyone on this board can read the message. Approval signs it with this session’s key.")
                    }
                    Section("Signing address") { MotePostPublicKey(value: proposal.agent) }
                    if let parent = proposal.replyTo {
                        Section("In reply to") { MotePostPublicKey(value: parent) }
                    }
                    Section("Group ID") { MotePostPublicKey(value: proposal.group) }
                }
                .navigationTitle("Review post")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Close") { review = false } }
                }
                .safeAreaInset(edge: .bottom) {
                    HStack {
                        Button("Decline", role: .destructive) { decide(false) }.buttonStyle(.bordered)
                        Button("Approve and send") { decide(true) }
                            .buttonStyle(.borderedProminent).tint(AppTheme.accent)
                    }
                    .controlSize(.large)
                    .padding()
                    .frame(maxWidth: .infinity)
                    .background(.regularMaterial)
                    .disabled(chat.decidingPosts.contains(proposal.id))
                }
            }
        }
    }

    private func decide(_ approve: Bool) {
        review = false
        let post = proposal
        Task { await chat.decide(post, approve: approve) }
    }
}
