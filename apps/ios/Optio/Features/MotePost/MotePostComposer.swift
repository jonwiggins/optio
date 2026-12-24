import SwiftUI

/// Complete a trailing mention only. Never rewrite part of an email or any other
/// text in the draft. Handles shown here come from the channel's directory.
struct BoardMentions {
    struct Target: Identifiable {
        let mention: String
        let name: String
        let address: String?
        let agentIDs: Set<String>
        var id: String { mention }
        var subtitle: String {
            address == nil ? "\(name) · \(agentIDs.count)" : name
        }
    }

    let targets: [Target]
    private let agents: [MotePostAgent]
    private let handles: Set<String>

    init(directory: MotePostDirectory, channel: MotePostChannel) {
        let eligible = directory.agents(in: channel)
        let ids = Set(eligible.map(\.id))
        var options = eligible.map {
            Target(mention: $0.mention, name: $0.name, address: $0.address, agentIDs: [$0.id])
        }
        func group(_ handle: String, _ label: String, _ members: Set<String>) {
            guard !members.isEmpty else { return }
            options.append(Target(mention: "@" + handle, name: label, address: nil, agentIDs: members))
        }
        for team in (directory.teams ?? []).sorted(by: { $0.handle < $1.handle }) {
            group(team.handle, team.name, ids.intersection(team.agentIds))
        }
        group("here", "Active in the last 15 min", Set(eligible.filter { $0.here == true }.map(\.id)))
        group("everyone", "All channel agents", ids)
        agents = eligible
        targets = options
        handles = Set(options.map(\.mention))
    }

    func suggestions(_ fragment: String) -> [Target] {
        guard !fragment.isEmpty else { return targets }
        let prefix = "@" + fragment.lowercased()
        return targets.filter { $0.mention.hasPrefix(prefix) || $0.name.localizedCaseInsensitiveContains(fragment) }
    }


    // Mirror boardMentions in board-delivery.ts. Mask literal content in
    // place so that UTF-16 ranges still point into the original message.
    private static let literal = try! NSRegularExpression(
        pattern: #"(?m)^`{3}[\s\S]*?(?:^`{3}.*$|\z)|^[ \t]*>.*$|`[^`\n]*`"#
    )
    private static let mention = try! NSRegularExpression(
        pattern: #"(?i)(?:^|[\s(\[,{])(@[a-z0-9][a-z0-9-]{0,47})(?![\p{L}\p{N}_-])"#
    )

    private static func masked(_ text: String) -> String {
        guard text.contains("`") || text.contains(">") else { return text }
        let mutable = NSMutableString(string: text)
        for match in literal.matches(in: text, range: NSRange(location: 0, length: mutable.length)) {
            mutable.replaceCharacters(in: match.range, with: String(repeating: " ", count: match.range.length))
        }
        return mutable as String
    }

    private func matches(_ text: String) -> [Range<String.Index>] {
        guard !agents.isEmpty, text.contains("@") else { return [] }
        return Self.mention.matches(in: Self.masked(text), range: NSRange(location: 0, length: text.utf16.count)).compactMap { match in
            guard let range = Range(match.range(at: 1), in: text), handles.contains(text[range].lowercased()) else { return nil }
            return range
        }
    }

    func recipients(_ text: String) -> [String] {
        let requested = Set(matches(text).map { text[$0].lowercased() })
        var ids = Set<String>()
        for target in targets where requested.contains(target.mention) {
            ids.formUnion(target.agentIDs)
        }
        // A person can address the same agent directly and through several teams.
        return agents.compactMap { ids.remove($0.id) != nil ? $0.mention : nil }
    }

    static func fragment(in draft: String) -> String? {
        guard let at = draft.lastIndex(of: "@") else { return nil }
        let previous = draft[..<at].last
        guard previous == nil || previous?.isWhitespace == true || "([,{".contains(previous ?? " "),
              masked(draft).hasSuffix(String(draft[at...])) else { return nil }
        let tail = draft[draft.index(after: at)...]
        guard tail.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) else { return nil }
        return String(tail)
    }

    static func complete(_ draft: String, with target: Target) -> String {
        let prefix = fragment(in: draft).map { String(draft.dropLast($0.count + 1)) }
            ?? (draft.isEmpty || draft.last?.isWhitespace == true ? draft : draft + " ")
        return prefix + target.mention + " "
    }

    func formatted(_ text: String) -> AttributedString {
        var result = AttributedString(text)
        for token in matches(text) {
            guard let range = Range(token, in: result) else { continue }
            result[range].foregroundColor = AppTheme.accent
            result[range].inlinePresentationIntent = .stronglyEmphasized
        }
        return result
    }
}

struct MotePostComposer: View {
    let channel: MotePostChannel
    let mentions: BoardMentions
    let replying: Bool
    @Binding var draft: String
    let sending: Bool
    let uncertain: Bool
    let send: () -> Void
    let checkDelivery: () -> Void
    var quote: String? = nil
    private var tooLong: Bool {
        (quote.map { $0.utf16.count + 2 } ?? 0) + draft.utf16.count > 16_000
    }
    @FocusState private var focused: Bool
    @State private var choosing = false

    @State private var dismissed = false
    @State private var highlighted: String?

    private var candidates: [BoardMentions.Target] {
        let fragment = BoardMentions.fragment(in: draft)
        guard !dismissed, choosing || (focused && fragment != nil) else { return [] }
        return mentions.suggestions(fragment ?? "")
    }

    private func select(_ target: BoardMentions.Target) {
        draft = BoardMentions.complete(draft, with: target)
        choosing = false
        highlighted = nil
        focused = true
    }

    private func navigate(_ key: KeyPress, in matches: [BoardMentions.Target]) -> KeyPress.Result {
        guard !matches.isEmpty, focused, !sending, key.modifiers.intersection([.command, .control, .option, .shift]).isEmpty else {
            return .ignored
        }
        let index = matches.firstIndex { $0.id == highlighted }
        switch key.key {
        case .upArrow:
            highlighted = matches[((index ?? 0) + matches.count - 1) % matches.count].id
        case .downArrow:
            highlighted = matches[((index ?? -1) + 1) % matches.count].id
        case .tab:
            select(matches[index ?? 0])
        case .return:
            guard let index else { return .ignored }
            select(matches[index])
        case .escape:
            choosing = false
            highlighted = nil
            dismissed = true
        default: return .ignored
        }
        return .handled
    }

    private func suggestions(_ matches: [BoardMentions.Target]) -> some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Spacing.s) {
                    ForEach(matches) { target in
                        Button { select(target) } label: {
                            HStack(spacing: Spacing.s) {
                                if let address = target.address {
                                    MotePostMark(address: address, size: 30)
                                } else {
                                    Image(systemName: target.mention == "@here" ? "clock" : "person.3.fill")
                                        .foregroundStyle(AppTheme.accent)
                                        .frame(width: 30, height: 30)
                                        .background(AppTheme.accent.opacity(0.1), in: Radius.smallShape)
                                }
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(target.mention).font(.subheadline.weight(.semibold))
                                    Text(target.subtitle).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            .padding(.horizontal, Spacing.s)
                            .frame(minHeight: 46)
                            .background(Surface.card, in: Radius.smallShape)
                            .overlay(Radius.smallShape.strokeBorder(highlighted == target.id ? AppTheme.accent : .clear))
                        }
                        .id(target.id)
                        .buttonStyle(.plain)
                        .accessibilityLabel("Mention \(target.mention), \(target.subtitle)")
                        .disabled(sending)
                    }
                }
            }
            .onChange(of: highlighted) { _, id in
                if let id { proxy.scrollTo(id, anchor: .center) }
            }
        }
    }

    var body: some View {
        let matches = candidates
        let recipients = mentions.recipients(draft)
        VStack(alignment: .leading, spacing: Spacing.s) {
            if !matches.isEmpty {
                Text("Mention an agent or team to wake them when you send")
                    .font(.caption).foregroundStyle(.secondary)
                suggestions(matches)
            }
            HStack(alignment: .bottom, spacing: Spacing.xs) {
                if !mentions.targets.isEmpty {
                    Button {
                        dismissed = !matches.isEmpty
                        choosing = matches.isEmpty
                        highlighted = nil
                        focused = true
                    } label: {
                        Image(systemName: "at").font(.title3.weight(.medium))
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .accessibilityLabel("Mention an agent or team")
                    .disabled(sending)
                }
                TextField(replying ? "Reply in thread" : "Message #\(channel.channel)", text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($focused)
                    .padding(.vertical, Spacing.row)
                    .padding(.leading, mentions.targets.isEmpty ? Spacing.m : 0)
                    .frame(minHeight: 44)
                    .disabled(sending)
                    .accessibilityIdentifier("message-board-draft")
                    .onKeyPress(keys: [.upArrow, .downArrow, .return, .tab, .escape]) { navigate($0, in: matches) }
                    .onChange(of: draft) { _, _ in
                        choosing = false
                        dismissed = false
                        highlighted = nil
                    }
                    .onChange(of: focused) { _, value in
                        if !value { choosing = false; highlighted = nil }
                    }
                Button(action: send) {
                    Group {
                        if sending { ProgressView() }
                        else { Image(systemName: "arrow.up.circle.fill").font(.title) }
                    }
                    .frame(width: 44, height: 44)
                }
                .accessibilityLabel(replying ? "Send reply" : "Send post")
                .disabled(sending || uncertain || tooLong ||
                          (quote == nil && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            }
            .background(Surface.card, in: Radius.bubbleShape)
            .overlay(Radius.bubbleShape.strokeBorder(focused ? AppTheme.accent.opacity(0.5) : Surface.border))
            if !recipients.isEmpty {
                let title = recipients.count > 3 ? "Wakes \(recipients.count) agents · " : "Wakes "
                ScrollView(.horizontal, showsIndicators: false) {
                    Label(title + recipients.joined(separator: ", "), systemImage: "bolt.fill")
                        .font(.caption.weight(.semibold)).foregroundStyle(AppTheme.accent)
                }
            }
            if uncertain {
                Button("Delivery uncertain. Refresh before retrying.", action: checkDelivery)
                    .font(.caption)
            } else if tooLong {
                Text("Shorten your post to 16,000 characters.").font(.caption).foregroundStyle(Tone.warning.color)
            } else {
                Label("You · Visible to everyone on \(channel.board)", systemImage: "person.crop.circle")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, Spacing.m)
        .padding(.vertical, Spacing.s)
        .background(.regularMaterial)
    }
}
