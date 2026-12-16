import SwiftUI

/// Renders a transcript of `AgentLogEntry` rows the way the web log viewer does:
/// assistant text as prose, tool calls as collapsible monospace blocks, thinking
/// dimmed, errors red. Used for task logs, job run logs, review logs, session chat
/// and persistent-agent turns alike so every surface reads the same.
///
/// The rows are laid out eagerly, a window of them at a time (`TranscriptScroll`
/// explains why): the end of the conversation is a real position, so the view
/// opens there, stays there while the reader is at it — through new output, the
/// keyboard, a rotation, a fold — and keeps the reader's place when they aren't.
struct AgentLogView: View {
    let entries: [AgentLogEntry]
    var autoScroll = true
    /// Fold each turn's in-between work (tool calls, thinking, running
    /// commentary) into one row, leaving what was said and the last reply —
    /// `AgentLogFold`.
    var foldSteps = false
    /// The log ends before the first entry: offer to load earlier ones.
    var onLoadEarlier: (() async -> Void)?
    var loadingEarlier = false
    /// The last steps row is the agent at work: it shows the step it's on.
    var working = false
    /// An explicit local send should reveal its bubble even while reading back.
    var sendRevision = 0

    /// The reader is at the end: new entries scroll into view. Once they scroll
    /// up to read back, a live log stops pulling them down.
    @State private var showSubagents = false
    @State private var pinned = true
    @State private var jumpRequest = 0
    @State private var identity = TranscriptIdentity()
    /// The first row shown, once the reader has left the end; nil while the
    /// window simply follows the end of the log.
    @State private var fixedStart: Int?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Rows laid out at once. Enough for a long read back; more on request.
    static let window = 120

    private struct Shown: Identifiable {
        let id: Int
        let block: AgentLogBlock
    }

    var body: some View {
        // Derive from this render's entries: reconnects and optimistic echo
        // replacement can shrink the array, invalidating cached block indices.
        let batches = self.entries.compactMap(SubagentInspector.batch)
        let entries = batches.isEmpty ? self.entries : self.entries.filter { $0.metadata?["subagent"] == nil && $0.metadata?["frame"]?["batch"] == nil }
        let origin = identity.origin(for: entries)
        let blocks = foldSteps ? AgentLogFold.blocks(entries) : entries.indices.map(AgentLogBlock.entry)
        let tailStart = blocks.count > Self.window ? blocks[blocks.count - Self.window].id + origin : Int.min
        let start = fixedStart ?? tailStart
        let firstShown = blocks.firstIndex { $0.id + origin >= start } ?? 0
        let shown = blocks[firstShown...]

        TranscriptScroll(
            pinned: $pinned,
            follows: autoScroll,
            jumpRequest: jumpRequest,
            headKey: shown.first.map { $0.id + origin }
        ) {
            VStack(alignment: .leading, spacing: 14) {
                if firstShown > 0 {
                    earlierButton("Show earlier messages", busy: false) {
                        fixedStart = blocks[max(0, firstShown - Self.window)].id + origin
                    }
                } else if let onLoadEarlier {
                    earlierButton("Load earlier messages", busy: loadingEarlier) {
                        // Hold the window where it is: the page lands above it.
                        if fixedStart == nil { fixedStart = shown.first.map { $0.id + origin } }
                        Task {
                            await onLoadEarlier()
                            fixedStart = Int.min
                        }
                    }
                }
                // Identity is the row's place in the whole log, not in this array:
                // a page landing in front shifts every index and no identity.
                ForEach(shown.map { Shown(id: $0.id + origin, block: $0) }) { row in
                    switch row.block {
                    case .entry(let i):
                        AgentLogRow(entry: entries[i]).equatable()
                    case .steps(let range):
                        AgentLogStepsRow(entries: entries[range], working: working && row.block == blocks.last).equatable()
                    }
                }
            }
            .padding(.horizontal, Spacing.l)
            .padding(.top, Spacing.l)
            .padding(.bottom, Spacing.m)
            .frame(maxWidth: TranscriptMetrics.readableWidth)
            .frame(maxWidth: .infinity)
        }
        .accessibilityIdentifier("agent-transcript")
        .overlay(alignment: .bottomTrailing) {
            Group {
                if !pinned, !entries.isEmpty, autoScroll {
                    Button {
                        jumpRequest += 1
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.body.weight(.semibold))
                            .frame(width: 44, height: 44)
                            .floatingGlass(in: Circle())
                            .overlay(Circle().strokeBorder(Surface.border, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .padding(Spacing.m)
                    .accessibilityLabel("Scroll to the end")
                    .transition(.scale(scale: 0.8).combined(with: .opacity))
                }
            }
            .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: pinned)
        }
        .safeAreaInset(edge: .top, alignment: .leading) {
            if !batches.isEmpty {
                Button { showSubagents = true } label: { Label("Subagents (\(Set(batches.map { $0.agent.id }).count))", systemImage: "point.3.connected.trianglepath.dotted") }
                    .subagentInspector(isPresented: $showSubagents) { SubagentInspector(batches: batches) }
            }
        }
        .onChange(of: pinned) { _, atEnd in
            // Away from the end the window stops sliding, so rows don't leave
            // from under the reader; back at the end it follows the log again.
            fixedStart = atEnd ? nil : (fixedStart ?? (tailStart == Int.min ? nil : tailStart))
        }
        .onChange(of: sendRevision) { _, _ in jumpRequest += 1 }
    }

    private func earlierButton(_ title: String, busy: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if busy { ProgressView().controlSize(.mini) } else { Image(systemName: "arrow.up").font(.caption2.weight(.semibold)) }
                Text(title)
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(AppTheme.secondaryText)
            .padding(.horizontal, Spacing.m)
            .frame(minHeight: 36)
            .background(Surface.inset, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .frame(maxWidth: .infinity)
    }
}

enum TranscriptMetrics {
    /// Prose wider than this is hard to track from line to line: on a wide pane
    /// the conversation keeps a readable column, centred.
    static let readableWidth: CGFloat = 760

    /// A scroll view's geometry, and the two questions the transcript asks of it.
    struct Scroll: Equatable {
        var offset: CGFloat
        var content: CGSize
        var container: CGSize
        var top: CGFloat = 0
        var bottom: CGFloat = 0
        /// The bottom edge of what can be seen (above the dock and the keyboard), in content coordinates.
        var visibleMaxY: CGFloat

        /// How far the last line is below the visible area.
        var distanceFromEnd: CGFloat { content.height - visibleMaxY }

        /// At the end, or with nothing to scroll.
        var atEnd: Bool { distanceFromEnd <= 12 }

        /// A drag can coincide with a resize (keyboard dismissal or streamed
        /// content). Let the gesture own the offset through deceleration.
        func pinDuringGesture(from old: Scroll, pinned: Bool) -> Bool {
            if offset < old.offset { return atEnd && pinned }
            if offset > old.offset { return atEnd }
            return pinned
        }

        /// The offset in this geometry that shows what `old` showed at its top,
        /// when the content has been laid out again at another width: the same
        /// fraction of the way through, kept inside what can be scrolled.
        func offset(matching old: Scroll) -> CGFloat {
            guard old.content.height > 0 else { return offset }
            let fraction = min(max((old.offset + old.top) / old.content.height, 0), 1)
            let lowest = -top
            let highest = max(lowest, offset + distanceFromEnd)
            return min(max(fraction * content.height - top, lowest), highest)
        }
    }
}

/// Stable row identities for a log that grows at both ends. A row's identity is
/// its entry's index counted from where the log started on this screen, so a
/// page of earlier entries landing in front moves no row that was already
/// there — its expanded state, its selection and the reader's place all hold.
final class TranscriptIdentity {
    private var origin = 0
    private var head: AgentLogEntry?
    private var count = 0

    /// The identity of `entries[0]`. Idempotent for the same array.
    func origin(for entries: [AgentLogEntry]) -> Int {
        defer {
            if let first = entries.first { head = first }
            count = entries.isEmpty ? count : entries.count
        }
        guard let known = head, let first = entries.first, first != known else { return origin }
        let added = entries.count - count
        if added > 0, entries[added] == known { origin -= added }
        return origin
    }
}

/// One row of a folded log: an entry, or a run of steps (indices into the entries).
enum AgentLogBlock: Hashable {
    case entry(Int)
    case steps(Range<Int>)

    /// The first entry's index: stays put as a turn grows.
    var id: Int {
        switch self {
        case .entry(let i): return i
        case .steps(let r): return r.lowerBound
        }
    }
}

/// Port of `foldTranscript()` in the web's `transcript-view.tsx`. What reads as
/// the conversation: what you (or a background task, another agent, a
/// compaction) put in, and the agent's last reply to it. Everything between —
/// tool calls, thinking, the agent's running commentary — folds into one
/// steps row, so a turn with a hundred tool calls reads as your message, one
/// folded line, and the answer.
enum AgentLogFold {
    static func blocks(_ entries: [AgentLogEntry]) -> [AgentLogBlock] {
        var out: [AgentLogBlock] = []
        func pushSteps(_ r: Range<Int>) {
            if r.count == 1 { out.append(.entry(r.lowerBound)) } else if r.count > 1 { out.append(.steps(r)) }
        }
        // Per turn (what follows each opener): the steps before its last reply,
        // the reply, then the steps after it — a turn still at work has those.
        func flush(_ turn: Range<Int>) {
            guard let reply = turn.last(where: { isReply(entries[$0]) }) else {
                pushSteps(turn)
                return
            }
            pushSteps(turn.lowerBound..<reply)
            out.append(.entry(reply))
            pushSteps((reply + 1)..<turn.upperBound)
        }
        var start = 0
        for (i, e) in entries.enumerated() where opensTurn(e) {
            flush(start..<i)
            out.append(.entry(i))
            start = i + 1
        }
        flush(start..<entries.count)
        return out
    }

    static func opensTurn(_ e: AgentLogEntry) -> Bool {
        switch e.type {
        case .text: return e.metadata?["role"]?.stringValue != nil
        case .system: return e.metadata?["source"]?.stringValue != nil
        default: return false
        }
    }

    static func isReply(_ e: AgentLogEntry) -> Bool {
        e.type == .text && e.metadata?["role"]?.stringValue == nil
    }

    /// "12 tool calls · 3 messages · thinking".
    static func summary(_ entries: ArraySlice<AgentLogEntry>) -> String {
        var tools = 0, messages = 0, thinking = 0
        for e in entries {
            switch e.type {
            case .toolUse, .toolResult: tools += 1
            case .thinking: thinking += 1
            default: messages += 1
            }
        }
        func plural(_ n: Int, _ noun: String) -> String { "\(n) \(noun)\(n == 1 ? "" : "s")" }
        return [
            tools > 0 ? plural(tools, "tool call") : nil,
            messages > 0 ? plural(messages, "message") : nil,
            thinking > 0 ? "thinking" : nil,
        ].compactMap { $0 }.joined(separator: " · ")
    }

    static func failures(_ entries: ArraySlice<AgentLogEntry>) -> Int {
        entries.filter { $0.metadata?["resultIsError"]?.boolValue == true || $0.type == .error }.count
    }
}

/// A turn's in-between work folded to one line — what it holds, and while the
/// agent is at it the step it's on. Open, every step reads as its own row.
struct AgentLogStepsRow: View, Equatable {
    let entries: ArraySlice<AgentLogEntry>
    var working = false
    @State private var expanded = false

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.working == rhs.working && lhs.entries == rhs.entries
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    if working, !expanded {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                    }
                    Text(AgentLogFold.summary(entries)).font(.caption.weight(.medium))
                    let failed = AgentLogFold.failures(entries)
                    if failed > 0 {
                        Text("· \(failed) failed").font(.caption).foregroundStyle(Tone.danger.textStyle)
                    }
                    if working, !expanded, let current {
                        ViewThatFits(in: .horizontal) {
                            Text("· \(current.detail)").fixedSize()
                            Text("· \(current.name)").fixedSize()
                            Color.clear.frame(width: 0, height: 0)
                        }
                        .font(.caption2.monospaced())
                        .foregroundStyle(AppTheme.mutedText)
                        .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .foregroundStyle(AppTheme.secondaryText)
                .padding(.horizontal, Spacing.m)
                .frame(minHeight: 34)
                .background(Surface.inset.opacity(0.7), in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(AgentLogFold.summary(entries)), \(expanded ? "expanded" : "collapsed")")
            if expanded {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(entries.indices, id: \.self) { i in
                        AgentLogRow(entry: entries[i]).equatable()
                    }
                }
                .padding(.leading, Spacing.m)
                .overlay(alignment: .leading) { Surface.border.frame(width: 1.5).clipShape(Capsule()) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The last step, while working: "Shell · npm test".
    private var current: (name: String, detail: String)? {
        guard let last = entries.last, last.type == .toolUse else { return nil }
        let name = last.metadata?["toolName"]?.stringValue ?? "tool"
        let summary = (last.metadata?["summary"]?.stringValue ?? "").replacingOccurrences(of: "\n", with: " ")
        return (name, summary.isEmpty ? name : "\(name) · \(summary.prefix(60))")
    }
}

// MARK: - Scroll container

/// The transcript's scroll view. Its rows are laid out eagerly rather than
/// lazily: a lazy stack only estimates the height of rows it hasn't drawn, so
/// "the end" is a guess, and every change of width — a rotation, an iPhone
/// Duo opening or closing, a pane resizing — or of height (the keyboard)
/// re-guesses it, which left the conversation parked in the middle or over a
/// stretch of rows that were never drawn (a blank screen until the next
/// scroll). Measured rows make the end exact, so this view can hold three
/// promises: it opens at the end; it stays at the end while the reader is
/// there, whatever changes size; and when they have scrolled away it never
/// moves what they are reading — not for new output, and not for earlier
/// messages landing above.
struct TranscriptScroll<Content: View>: View {
    @Binding var pinned: Bool
    var follows = true
    /// Bump to bring the reader back to the end.
    var jumpRequest = 0
    /// Identity of the first row shown; changes when rows land in front of it.
    var headKey: Int?
    @ViewBuilder var content: Content

    var body: some View {
        if #available(iOS 18.0, *) {
            MeasuredTranscriptScroll(pinned: $pinned, follows: follows, jumpRequest: jumpRequest, headKey: headKey) { content }
        } else {
            LegacyTranscriptScroll(pinned: $pinned, follows: follows, jumpRequest: jumpRequest, headKey: headKey) { content }
        }
    }
}

@available(iOS 18.0, *)
private struct MeasuredTranscriptScroll<Content: View>: View {
    @Binding var pinned: Bool
    let follows: Bool
    let jumpRequest: Int
    let headKey: Int?
    @ViewBuilder var content: Content

    /// What the scroll view last reported. Not `@State`: reading these never
    /// needs to redraw anything.
    private final class Tracker {
        var phase: ScrollPhase = .idle
        var prepended = false
        /// Until then, a scroll in progress is this view's own (a glide to the end).
        var ownScrollUntil = Date.distantPast
    }

    @State private var position = ScrollPosition(edge: .bottom)
    @State private var tracker = Tracker()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollView {
            content
        }
        .scrollPosition($position)
        .defaultScrollAnchor(follows ? .bottom : .top, for: .initialOffset)
        .defaultScrollAnchor(follows ? .bottom : .top, for: .alignment)
        .scrollDismissesKeyboard(.immediately)
        .onScrollPhaseChange { _, phase in tracker.phase = phase }
        .onScrollGeometryChange(for: TranscriptMetrics.Scroll.self) { geometry in
            TranscriptMetrics.Scroll(
                offset: geometry.contentOffset.y, content: geometry.contentSize, container: geometry.containerSize,
                top: geometry.contentInsets.top, bottom: geometry.contentInsets.bottom,
                visibleMaxY: geometry.visibleRect.maxY
            )
        } action: { old, new in
            switch tracker.phase {
            case .tracking, .interacting, .decelerating:
                let next = new.pinDuringGesture(from: old, pinned: pinned)
                if next != pinned { pinned = next }
                return
            default: break
            }
            guard old.content != new.content || old.container != new.container || old.bottom != new.bottom else {
                // Only the offset moved. The reader's own scrolling (or a tap on
                // the status bar) takes them off the end; arriving there pins.
                if new.atEnd {
                    if !pinned { pinned = true }
                } else if pinned, moving {
                    pinned = false
                }
                return
            }
            // Something changed size: new output, the keyboard, a rotation, a
            // fold, a row opening.
            guard follows else { return }
            let reflowed = old.container.width != new.container.width
            // A rotation or a fold animates the scroll view itself: that isn't the reader moving.
            if old.container != new.container { tracker.ownScrollUntil = Date().addingTimeInterval(0.8) }
            if pinned {
                if old.content.height == 0 || old.container != new.container || old.bottom != new.bottom || reduceMotion {
                    position.scrollTo(edge: .bottom)
                } else {
                    tracker.ownScrollUntil = Date().addingTimeInterval(0.6)
                    withAnimation(.snappy(duration: 0.25)) { position.scrollTo(edge: .bottom) }
                }
            } else if reflowed, old.content.height > 0 {
                // A new width re-wraps every row. Keep the reader at the same
                // place in the conversation, not the same number of points down.
                position.scrollTo(y: new.offset(matching: old))
            } else if tracker.prepended, new.content.height > old.content.height {
                // Earlier rows landed above: move by their height, so what was
                // being read stays exactly where it was.
                tracker.prepended = false
                position.scrollTo(y: old.offset + (new.content.height - old.content.height))
            } else if new.atEnd, new.content.height < old.content.height {
                // What was below the reader went away (a row closed): they are at the end.
                pinned = true
            }
        }
        .onChange(of: headKey) { old, new in
            if let old, let new, new < old { tracker.prepended = true }
        }
        .onChange(of: jumpRequest) { _, _ in
            pinned = true
            tracker.ownScrollUntil = Date().addingTimeInterval(0.6)
            withAnimation(reduceMotion ? nil : .snappy) { position.scrollTo(edge: .bottom) }
        }
    }

    /// A scroll that isn't this view's own glide to the end.
    private var moving: Bool {
        switch tracker.phase {
        case .animating: return Date() > tracker.ownScrollUntil
        default: return false
        }
    }
}

private struct TranscriptEndKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

/// iOS 17: no scroll geometry or phases. The end is a marker whose position in
/// the scroll view says whether the reader is there.
private struct LegacyTranscriptScroll<Content: View>: View {
    @Binding var pinned: Bool
    let follows: Bool
    let jumpRequest: Int
    let headKey: Int?
    @ViewBuilder var content: Content

    private static var space: String { "transcript-scroll" }
    private static var end: String { "transcript-end" }

    var body: some View {
        GeometryReader { container in
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 0) {
                        content
                        Color.clear.frame(height: 1)
                            .id(Self.end)
                            .background(GeometryReader { marker in
                                Color.clear.preference(key: TranscriptEndKey.self, value: marker.frame(in: .named(Self.space)).maxY)
                            })
                    }
                }
                .coordinateSpace(name: Self.space)
                .defaultScrollAnchor(follows ? .bottom : .top)
                .scrollDismissesKeyboard(.immediately)
                .onPreferenceChange(TranscriptEndKey.self) { endY in
                    pinned = endY <= container.size.height + 12
                }
                .onChange(of: container.size) { _, _ in
                    if follows, pinned { proxy.scrollTo(Self.end, anchor: .bottom) }
                }
                .onChange(of: headKey) { old, new in
                    if let old, let new, new < old, !pinned { proxy.scrollTo(old, anchor: .top) }
                }
                .onChange(of: jumpRequest) { _, _ in
                    withAnimation(.snappy) { proxy.scrollTo(Self.end, anchor: .bottom) }
                }
            }
        }
    }
}

// MARK: - Rows

struct AgentLogRow: View, Equatable {
    let entry: AgentLogEntry
    @State private var expanded = false

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.entry == rhs.entry }

    var body: some View {
        switch entry.type {
        case .text where isUser || isPrompt:
            userBubble
        case .system where systemSource != nil:
            systemNote
        case .text:
            ChatMarkdown(text: entry.content)
        case .thinking:
            Text(entry.content)
                .font(.footnote)
                .italic()
                .foregroundStyle(AppTheme.secondaryText)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .toolUse, .toolResult:
            toolBlock
        case .error:
            Label(entry.content, systemImage: "xmark.octagon")
                .font(.monoFootnote)
                .foregroundStyle(Tone.danger.textStyle)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .system, .info, .unknown:
            Text(entry.content)
                .font(.caption.monospaced())
                .foregroundStyle(AppTheme.secondaryText)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var toolName: String {
        entry.metadata?["toolName"]?.stringValue ?? (entry.type == .toolUse ? "tool" : "result")
    }

    // Optional metadata a producer may attach (see `LocalTranscriptLog`):
    // `role: "user"` marks a prompt typed by the human; `summary` is a tool call's
    // one-line summary shown in the header (the body is then the full input);
    // `result` / `resultIsError` fold the tool's result under its call.
    private var isUser: Bool { entry.metadata?["role"]?.stringValue == "user" }
    /// `role: "prompt"`: the prompt the session started with (the New work form,
    /// an automation's template), not a turn typed into it.
    private var isPrompt: Bool { entry.metadata?["role"]?.stringValue == "prompt" }
    /// `source` on a `.system` entry: what put a non-human turn in the conversation
    /// (a background task, another agent, a compaction, an interruption).
    private var systemSource: String? { entry.metadata?["source"]?.stringValue }
    private var summary: String? { entry.metadata?["summary"]?.stringValue }
    private var pairedResult: String? { entry.metadata?["result"]?.stringValue }
    private var isError: Bool {
        entry.metadata?["resultIsError"]?.boolValue == true || (entry.metadata?["exitCode"]?.intValue ?? 0) != 0
    }
    private var hasBody: Bool { !entry.content.isEmpty || pairedResult != nil }

    /// What the person said: a tinted bubble on the trailing side, the way every
    /// conversation on the phone reads. The opening prompt is the same shape in
    /// a neutral fill, labelled, since nobody typed it into this chat.
    private var userBubble: some View {
        let long = entry.content.count > 600 || entry.content.filter { $0 == "\n" }.count > 10
        return VStack(alignment: .trailing, spacing: 4) {
            VStack(alignment: .leading, spacing: 6) {
                if isPrompt {
                    Label("Prompt", systemImage: "doc.text")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(AppTheme.secondaryText)
                }
                Text(entry.content)
                    .font(.body)
                    .lineLimit(long && !expanded ? 8 : nil)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                if long {
                    Button(expanded ? "Show less" : "Show more") { withAnimation(.snappy) { expanded.toggle() } }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.plain)
                        .foregroundStyle(AppTheme.accent)
                        .frame(minHeight: 28)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(isPrompt ? AnyShapeStyle(Surface.inset) : AnyShapeStyle(AppTheme.accent.opacity(0.13)), in: Radius.bubbleShape)
            HStack(spacing: 6) {
                if let time = Self.shortTime(entry.timestamp) {
                    Text(time).monospacedDigit()
                }
                if let delivery = entry.metadata?["delivery"]?.stringValue {
                    Text(delivery)
                }
            }
            .font(.caption2)
            .foregroundStyle(AppTheme.mutedText)
            .padding(.trailing, 4)
        }
        .padding(.leading, 44)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(isPrompt ? "Prompt" : "You"): \(entry.content)")
    }

    /// A turn the agent CLI filed as the person's but isn't. The first line reads
    /// inline; the rest (a task's result, a compaction summary) folds away.
    private var systemNote: some View {
        let (label, icon, folds) = Self.systemTurn(systemSource ?? "other")
        let text = entry.content
        let newline = text.firstIndex(of: "\n")
        let head = folds ? label : "\(label) · \(newline.map { String(text[..<$0]) } ?? text)"
        let rest = folds ? text : newline.map { String(text[text.index(after: $0)...]).trimmingCharacters(in: .whitespacesAndNewlines) } ?? ""
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if !rest.isEmpty {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2)
                    }
                    Image(systemName: icon).font(.caption2)
                    Text(head).font(.caption).lineLimit(expanded ? nil : 2).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(AppTheme.secondaryText)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(rest.isEmpty)
            if expanded, !rest.isEmpty {
                Text(rest)
                    .font(.caption)
                    .foregroundStyle(AppTheme.secondaryText)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.fill.quaternary, in: Radius.smallShape)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Label, SF Symbol, and whether the whole text folds away, per `source`.
    private static func systemTurn(_ source: String) -> (String, String, Bool) {
        switch source {
        case "task": return ("Background task", "bell", false)
        case "agent": return ("Message from another agent", "person.2", false)
        case "compact": return ("Earlier conversation summarized", "rectangle.compress.vertical", true)
        case "interrupt": return ("Interrupted", "nosign", false)
        case "rewind": return ("Rolled back", "arrow.uturn.backward", false)
        default: return ("From the agent CLI", "info.circle", true)
        }
    }

    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .none
        f.timeStyle = .short
        return f
    }()

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoPlain = ISO8601DateFormatter()

    private static func shortTime(_ iso: String) -> String? {
        guard !iso.isEmpty else { return nil }
        let date = isoFractional.date(from: iso) ?? isoPlain.date(from: iso)
        return date.map { timeFormatter.string(from: $0) }
    }

    @ViewBuilder
    private var toolBody: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !entry.content.isEmpty {
                Text(entry.content)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(8)
                    .background(.fill.tertiary, in: Radius.smallShape)
            }
            if let pairedResult {
                Text(pairedResult.isEmpty ? "(no output)" : pairedResult)
                    .font(.caption.monospaced())
                    .foregroundStyle(isError ? Tone.danger.textStyle : AnyShapeStyle(AppTheme.secondaryText))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(8)
                    .background(.fill.quaternary, in: Radius.smallShape)
            }
        }
    }

    private var toolLabel: some View {
        HStack(spacing: 6) {
            Image(systemName: isError ? "exclamationmark.circle" : entry.type == .toolUse ? "wrench.and.screwdriver" : "arrow.turn.down.left")
                .font(.caption)
                .foregroundStyle(isError ? Tone.danger.textStyle : AnyShapeStyle(AppTheme.secondaryText))
            Text(toolName)
                .font(.caption.weight(.semibold).monospaced())
                .foregroundStyle(isError ? Tone.danger.textStyle : AnyShapeStyle(.primary))
            if let exit = entry.metadata?["exitCode"]?.intValue, exit != 0 {
                Text("exit \(exit)").font(.caption2).foregroundStyle(Tone.danger.textStyle)
            }
            Text((summary ?? entry.content).prefix(80).replacingOccurrences(of: "\n", with: " "))
                .font(.caption2.monospaced())
                .foregroundStyle(AppTheme.mutedText)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private var toolBlock: some View {
        if hasBody {
            DisclosureGroup(isExpanded: $expanded) { toolBody } label: { toolLabel }
                .tint(.secondary)
        } else {
            toolLabel.padding(.leading, 2)
        }
    }
}

// MARK: - Composer

/// Unsent text per conversation. A draft outlives the view that was showing
/// it: opening an iPhone Duo swaps the phone layout for the two-pane one, and
/// what was being typed has to be there on the other side (and when the
/// session is opened again later). A send in flight lives on the draft too, so
/// a composer rebuilt mid-send (the first message replaces an empty
/// conversation's placeholder) shows the same text and spinner, and sees the
/// text cleared when the send succeeds.
@MainActor
final class ChatDrafts {
    static let shared = ChatDrafts()
    private var drafts: [String: ComposerDraft] = [:]

    func draft(for key: String) -> ComposerDraft {
        if let draft = drafts[key] { return draft }
        let draft = ComposerDraft()
        drafts[key] = draft
        return draft
    }
}

/// The composer's text and its send. The text is cleared only once the send
/// succeeded, so a failed one (network error, 4xx/5xx, closed socket) never
/// loses the message; the screen shows the error the way it already does.
///
/// The field stays editable while a send is in flight. What it holds then:
/// - success: the sent text is removed. If the field still starts with it
///   (the person kept typing after it), only the rest stays; if they changed
///   the sent words themselves, nothing is removed, since those edits are theirs.
/// - failure: the field is left exactly as it is, the message plus anything
///   typed since, ready to send again.
@MainActor
@Observable
final class ComposerDraft {
    var text = ""
    /// A send is in flight: a second tap (or ⌘↩) does nothing until it settles.
    private(set) var sending = false

    func canSend(disabled: Bool = false) -> Bool {
        !disabled && !sending && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Hands the trimmed text to `deliver`, which reports whether it was sent.
    @discardableResult
    func send(disabled: Bool = false, _ deliver: (String) async -> Bool) async -> Bool {
        guard canSend(disabled: disabled) else { return false }
        let typed = text
        let message = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        sending = true
        defer { sending = false }
        guard await deliver(message) else { return false }
        text = Self.remaining(after: typed, in: text)
        return true
    }

    /// What stays in the field once `sent` was delivered and it now holds `now`.
    static func remaining(after sent: String, in now: String) -> String {
        guard now.hasPrefix(sent) else { return now }
        let rest = now.dropFirst(sent.count)
        return String(rest.drop { $0.isWhitespace || $0.isNewline })
    }
}

/// What sits at the foot of a conversation: status lines and the composer,
/// floating over the end of the transcript, which fades out beneath them.
struct ChatDock<Content: View>: View {
    var scrim: Color = Surface.page
    @ViewBuilder var content: Content

    var body: some View {
        VStack(spacing: 0) { content }
            .frame(maxWidth: TranscriptMetrics.readableWidth)
            .frame(maxWidth: .infinity)
            // Solid under the dock so its text never fights the conversation;
            // the last lines fade into it rather than being cut off.
            .background(alignment: .top) {
                VStack(spacing: 0) {
                    LinearGradient(colors: [scrim.opacity(0), scrim], startPoint: .top, endPoint: .bottom).frame(height: 20)
                    scrim
                }
                .padding(.top, -20)
                .ignoresSafeArea(edges: .bottom)
                .allowsHitTesting(false)
            }
    }
}

/// The message field with its send button inside it. Return adds a line; the
/// button (or ⌘↩ on a keyboard) sends. While the keyboard is up a button beside
/// the field puts it away, and so does dragging the field or the conversation
/// down. `onSend` receives trimmed text and returns whether it was sent: the
/// text stays in the field until it was (`ComposerDraft`).
struct ChatComposer: View {
    var placeholder = "Message"
    var disabled = false
    /// Raise the keyboard on appear (deep links with `compose=1`).
    var autofocus = false
    /// Remembers the unsent text under this key (`ChatDrafts`).
    var draftKey: String? = nil
    var onSend: (String) async -> Bool
    /// The draft of a composer without a `draftKey`.
    @State private var ownDraft = ComposerDraft()
    @FocusState private var focused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var draft: ComposerDraft { draftKey.map { ChatDrafts.shared.draft(for: $0) } ?? ownDraft }
    private var sending: Bool { draft.sending }

    var body: some View {
        @Bindable var bound = draft
        HStack(alignment: .bottom, spacing: Spacing.s) {
            if focused {
                Button {
                    focused = false
                } label: {
                    Image(systemName: "keyboard.chevron.compact.down")
                        .font(.body)
                        .foregroundStyle(AppTheme.secondaryText)
                        .frame(width: 44, height: 44)
                        .floatingGlass(in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Hide keyboard")
                .accessibilityIdentifier("composer-hide-keyboard")
                .transition(.scale(scale: 0.6).combined(with: .opacity))
            }
            HStack(alignment: .bottom, spacing: 2) {
                TextField(placeholder, text: $bound.text, axis: .vertical)
                    .lineLimit(1...8)
                    .textFieldStyle(.plain)
                    .padding(.leading, 16)
                    .padding(.vertical, 11)
                    .focused($focused)
                    .submitLabel(.return)
                    .accessibilityIdentifier("composer-field")
                Button {
                    Task { await draft.send(disabled: disabled, onSend) }
                } label: {
                    Group {
                        if sending { ProgressView().tint(.white) } else { Image(systemName: "arrow.up").font(.subheadline.weight(.bold)) }
                    }
                    .frame(width: 32, height: 32)
                    .foregroundStyle(.white)
                    .background(canSend || sending ? AppTheme.accent : Color(.tertiaryLabel), in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .keyboardShortcut(.return, modifiers: .command)
                .accessibilityLabel("Send")
            }
            .frame(minHeight: 44)
            .floatingGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Surface.border.opacity(0.7), lineWidth: 0.5) }
        }
        .padding(.horizontal, Spacing.m)
        .padding(.top, Spacing.xs)
        .padding(.bottom, Spacing.s)
        .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: focused)
        // A downward drag on the composer puts the keyboard away.
        .simultaneousGesture(DragGesture(minimumDistance: 16).onEnded { drag in
            if focused, drag.translation.height > 24, abs(drag.translation.width) < 60 { focused = false }
        })
        .onAppear {
            if autofocus { focused = true }
        }
        .sensoryFeedback(.impact(flexibility: .soft), trigger: sending) { _, new in new }
    }

    private var canSend: Bool { draft.canSend(disabled: disabled) }
}
