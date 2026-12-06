import SwiftUI

/// Everything a session says about itself. The navigation bar shows the short
/// form (who, what, how it's doing); the details sheet shows all of it.
struct SessionIdentity {
    var title: String
    var runtime: String
    var status: String
    var tone: Tone
    /// The full place: a directory, a repo.
    var location: String
    var facts: Text? = nil
    var message: String? = nil
    var links: [WorkLink] = []
    var usageAgent: String? = nil
    var hostId: String? = nil

    /// The place, short enough for the bar: the last two path components.
    var place: String {
        let parts = location.split(separator: "/").filter { !$0.isEmpty }
        return parts.count > 2 ? parts.suffix(2).joined(separator: "/") : location
    }

    /// Shorter still: the directory's or repo's own name.
    var placeName: String {
        location.split(separator: "/").last.map(String.init) ?? location
    }
}

/// The session in one line of navigation bar: runtime mark with its state dot,
/// the title, and status · place beneath. It is the whole header — the
/// conversation gets the rest of the screen — and tapping it opens the details.
struct SessionTitleButton: View {
    let identity: SessionIdentity
    var action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button(action: action) {
            HStack(spacing: Spacing.s) {
                GlyphView(glyph: .agent(identity.runtime), size: 20)
                    .foregroundStyle(AppTheme.secondaryText)
                    .overlay(alignment: .bottomTrailing) {
                        StateDot(tone: identity.tone, size: 6)
                            .padding(1.5)
                            .background(Surface.page, in: Circle())
                            .offset(x: 4, y: 3)
                    }
                // The widest form that fits, so nothing ends in an ellipsis: the
                // title over status · place, then with a shorter place, then
                // without one, and for a long title in a narrow bar (a pane of
                // the workspace) the title alone on up to three lines. The state dot on
                // the mark and the line above the composer still say how it is doing.
                ViewThatFits(in: .horizontal) {
                    if !typeSize.isAccessibilitySize {
                        lines(place: identity.place)
                        lines(place: identity.placeName)
                        lines(place: nil)
                    }
                    Text(identity.title)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(3)
                        .minimumScaleFactor(0.8)
                        .lineSpacing(-3)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, Spacing.xs)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(identity.title), \(identity.status), \(WorkFeed.runtimeLabel(identity.runtime))")
        .accessibilityHint("Shows session details")
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("session-title")
    }

    private func lines(place: String?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(identity.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
            HStack(spacing: 4) {
                Text(identity.status)
                    .foregroundStyle(identity.tone == .idle || identity.tone == .muted ? AnyShapeStyle(AppTheme.secondaryText) : identity.tone.textStyle)
                if let place, !place.isEmpty {
                    Text("· \(place)").foregroundStyle(AppTheme.mutedText)
                }
            }
            .font(.caption2.weight(.medium))
        }
        .lineLimit(1)
        .fixedSize()
        .padding(.trailing, 14)
        .overlay(alignment: .trailing) {
            Image(systemName: "chevron.down")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(AppTheme.mutedText)
        }
    }
}

/// The full identity, in a sheet: title, path, status, usage, facts, links, and
/// whatever the screen adds (its command, its actions).
struct SessionDetailsSheet<Extra: View>: View {
    let identity: SessionIdentity
    @ViewBuilder var extra: Extra
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.l) {
                    SessionIdentityHeader(
                        title: identity.title, runtime: identity.runtime, status: identity.status, tone: identity.tone,
                        location: identity.location, facts: identity.facts, message: identity.message,
                        links: identity.links, usageAgent: identity.usageAgent, hostId: identity.hostId
                    ) { EmptyView() }
                    .clipShape(Radius.cardShape)
                    .overlay { Radius.cardShape.strokeBorder(Surface.border, lineWidth: 0.5) }
                    extra
                }
                .padding(Spacing.l)
            }
            .background(Surface.page)
            .navigationTitle("Details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .observesUsageIfNeeded(identity.usageAgent)
    }
}

/// A single line under the bar, only when the session has something to say
/// that can't wait for the details sheet: why it failed, where it is queued.
struct SessionNotice<Trailing: View>: View {
    let text: String
    var tone: Tone = .warning
    var systemImage = "exclamationmark.circle"
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
            Image(systemName: systemImage).foregroundStyle(tone.textStyle)
            Text(text)
                .foregroundStyle(AppTheme.secondaryText)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .font(.footnote)
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.s)
        .background(Surface.card)
        .overlay(alignment: .bottom) { Surface.border.frame(height: 0.5) }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("session-notice")
    }
}

extension SessionNotice where Trailing == EmptyView {
    init(text: String, tone: Tone = .warning, systemImage: String = "exclamationmark.circle") {
        self.init(text: text, tone: tone, systemImage: systemImage) { EmptyView() }
    }
}

private struct SessionChrome<Extra: View>: ViewModifier {
    let identity: SessionIdentity?
    let fallbackTitle: String
    @ViewBuilder var extra: Extra
    @State private var showDetails = false
    @Environment(\.workspacePane) private var pane
    @Environment(\.horizontalSizeClass) private var sizeClass

    func body(content: Content) -> some View {
        content
            // The system title still names the screen for the back stack,
            // VoiceOver and a vertical bar; the principal item draws it.
            .navigationTitle(identity?.title ?? fallbackTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let identity {
                    ToolbarItem(placement: .principal) {
                        SessionTitleButton(identity: identity) { showDetails = true }
                    }
                }
            }
            // A conversation pushed on a phone-width stack takes the whole
            // height: the tab bar comes back with the list. A pane in the wide
            // workspace is not pushed over anything, so its tab bar stays.
            .toolbar(pane == nil && sizeClass == .compact ? .hidden : .automatic, for: .tabBar)
            .sheet(isPresented: $showDetails) {
                if let identity { SessionDetailsSheet(identity: identity) { extra } }
            }
    }
}

extension View {
    /// Session chrome: the identity in the navigation bar (tap for details)
    /// instead of a header block above the conversation.
    func sessionChrome<Extra: View>(_ identity: SessionIdentity?, fallbackTitle: String = "Session",
                                    @ViewBuilder details extra: () -> Extra = { EmptyView() }) -> some View {
        modifier(SessionChrome(identity: identity, fallbackTitle: fallbackTitle, extra: extra))
    }

    /// `observesUsage()` only when there is a usage pill to feed.
    @ViewBuilder
    fileprivate func observesUsageIfNeeded(_ agent: String?) -> some View {
        if UsageLimits.providerKey(for: agent) != nil { observesUsage() } else { self }
    }
}
