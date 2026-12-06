import SwiftUI

/// A compact session card, following the web session rail: runtime mark with a
/// status dot, title and place, then status and recency. Shared by Work,
/// Overview and Machines.
struct WorkRowView: View {
    @Environment(SessionStore.self) private var session
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var runtimeSize: CGFloat = 40
    let row: WorkRow
    /// Machines already names the host around its rows.
    var whereLabel: String? = nil

    private var privateTag: PrivateTag {
        PrivateTag(ownerUserId: row.ownerUserId, ownerName: row.ownerName,
                   viewerId: session.user?.id, isAdmin: session.user?.isAdmin ?? false)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(alignment: .top, spacing: Spacing.m) {
                GlyphView(glyph: row.whoGlyph, size: 36)
                    .foregroundStyle(AppTheme.secondaryText)
                    .frame(width: runtimeSize, height: runtimeSize)
                    .overlay(alignment: .bottomTrailing) {
                        StateDot(tone: row.status.tone, size: 8)
                            .padding(2)
                            .background(Surface.card, in: Circle())
                            .offset(x: 3, y: 3)
                    }
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
                        Text(row.name.isEmpty ? "Untitled" : row.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if row.pinned {
                            Image(systemName: "pin.fill")
                                .font(.caption2)
                                .foregroundStyle(AppTheme.secondaryText)
                                .accessibilityHidden(true)
                        }
                    }
                    Text(placeLabel)
                        .font(.caption.monospaced())
                        .foregroundStyle(AppTheme.mutedText)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                        .truncationMode(.middle)
                }
            }

            ViewThatFits(in: .horizontal) {
                HStack(spacing: Spacing.s) {
                    location
                    Spacer(minLength: 0)
                    recency
                }
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    location
                    recency
                }
            }

            status

            if let note = row.note, !note.isEmpty, !note.hasPrefix("PR ") {
                Text(note)
                    .font(.caption)
                    .foregroundStyle(row.status == .needsYou || row.status == .failed
                        ? row.status.tone.textStyle : AnyShapeStyle(AppTheme.mutedText))
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            }

            // Interactive sessions need no repeated "now / waits for me" grid.
            // Definitions and PR work retain the trigger and exit condition.
            if row.recurring || row.then == .untilMerged || row.then == .waitsForMessages || row.when != "now" {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Spacing.m) { attributes }
                    VStack(alignment: .leading, spacing: Spacing.xs) { attributes }
                }
                .font(.caption)
                .foregroundStyle(AppTheme.mutedText)
            }
            SessionLinkBadges(links: row.links, primaryPR: row.prUrl, prState: row.prState)
            privateTag
        }
        .padding(.vertical, Spacing.row)
        .accessibilityElement(children: .contain)
        .accessibilityLabel([
            row.name.isEmpty ? "Untitled" : row.name,
            row.whoLabel, row.pinned ? "pinned" : nil, privateTag.text,
            whereLabel ?? row.where.label, row.statusLabel, row.note,
            row.origin.map { "from \($0.label)" } ?? row.when, row.then.label,
            row.lastActivity.map { $0.relativeDescription },
            row.links.isEmpty ? nil : "\(row.links.count) linked tickets and pull requests",
        ].compactMap { $0 }.joined(separator: ", "))
    }

    private var placeLabel: String {
        if let whereLabel { return whereLabel }
        if let dir = row.where.dir {
            return dir.split(separator: "/").suffix(2).joined(separator: "/")
        }
        return row.where.label
    }

    private var location: some View {
        Label(row.where.hostName ?? (row.where.target == .pod ? "Optio pod" : "Machine"),
              systemImage: row.where.systemImage)
            .font(.caption)
            .foregroundStyle(AppTheme.mutedText)
            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
    }

    private var status: some View {
        Text(row.statusLabel)
            .font(.caption.weight(.medium))
            .foregroundStyle(row.status == .needsYou || row.status == .failed || row.status == .running
                ? row.status.tone.textStyle : AnyShapeStyle(AppTheme.secondaryText))
            .fixedSize(horizontal: false, vertical: true)
    }

    private var recency: some View {
        HStack(spacing: Spacing.s) {
            if let last = row.lastActivity {
                Text(last.relativeDescription)
                    .font(.caption)
                    .foregroundStyle(AppTheme.mutedText)
                    .monospacedDigit()
                    .fixedSize()
            }
        }
    }

    @ViewBuilder private var attributes: some View {
        HStack(spacing: 6) {
            GlyphView(glyph: row.whenGlyph, size: 13)
            Text(row.origin?.label ?? row.when)
        }
        Label(row.then.label, systemImage: row.then.systemImage)
    }
}

/// A row of the list beside the workspace's panes: two lines, so a column half
/// an open Duo wide shows a dozen sessions rather than four cards. Who (mark
/// and state dot), the name, how it is doing and where; the rest is one tap away.
struct WorkRowCompactView: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var markSize: CGFloat = 26
    let row: WorkRow
    /// Off where the list draws the age itself, in a column with its split button.
    var showsAge = true

    /// "storefront", from a directory or a repo; the host when there is neither.
    static func place(_ row: WorkRow) -> String {
        if let dir = row.where.dir, let last = dir.split(separator: "/").last { return String(last) }
        return row.where.hostName ?? row.where.label
    }

    /// "now", "4m", "2h", "3d", "5w": how long ago, in the room a slim row has.
    static func age(since date: Date, now: Date = .now) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        switch seconds {
        case ..<60: return "now"
        case ..<3600: return "\(Int(seconds / 60))m"
        case ..<86_400: return "\(Int(seconds / 3600))h"
        case ..<(86_400 * 14): return "\(Int(seconds / 86_400))d"
        default: return "\(Int(seconds / (86_400 * 7)))w"
        }
    }

    /// The second line's lead: the note when it says why the row needs someone
    /// ("Waiting for approval"), else the status.
    static func state(_ row: WorkRow) -> String {
        if row.status == .needsYou || row.status == .failed, let note = row.note, !note.isEmpty, !note.hasPrefix("PR ") { return note }
        return row.statusLabel.prefix(1).uppercased() + row.statusLabel.dropFirst()
    }

    private var loud: Bool { row.status == .needsYou || row.status == .failed || row.status == .running }

    var body: some View {
        HStack(alignment: .center, spacing: Spacing.m) {
            GlyphView(glyph: row.whoGlyph, size: markSize - 4)
                .foregroundStyle(AppTheme.secondaryText)
                .frame(width: markSize, height: markSize)
                .overlay(alignment: .bottomTrailing) {
                    StateDot(tone: row.status.tone, size: 7)
                        .padding(1.5)
                        .background(Surface.card, in: Circle())
                        .offset(x: 3, y: 3)
                }
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: Spacing.xs) {
                    Text(row.name.isEmpty ? "Untitled" : row.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(typeSize.isAccessibilitySize ? 4 : 3)
                        // Its own height, always: a row that keeps animating (a working
                        // session's dot) is otherwise measured a line short and cut off.
                        .fixedSize(horizontal: false, vertical: true)
                    if row.pinned {
                        Image(systemName: "pin.fill").font(.system(size: 9)).foregroundStyle(AppTheme.mutedText).accessibilityHidden(true)
                    }
                    Spacer(minLength: Spacing.xs)
                    if showsAge, let last = row.lastActivity?.isoDate {
                        Text(Self.age(since: last))
                            .font(.caption2)
                            .foregroundStyle(AppTheme.mutedText)
                            .monospacedDigit()
                            .fixedSize()
                    }
                }
                (Text(Self.state(row)).foregroundStyle(loud ? row.status.tone.textStyle : AnyShapeStyle(AppTheme.secondaryText))
                    + Text(" · \(Self.place(row))").foregroundStyle(AppTheme.mutedText)
                    + Text(row.prUrl != nil || !row.links.isEmpty ? "  \(Image(systemName: "link"))" : "").font(.system(size: 9, weight: .semibold)).foregroundStyle(AppTheme.mutedText))
                    .font(.caption)
                    .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([
            row.name.isEmpty ? "Untitled" : row.name, row.whoLabel, row.pinned ? "pinned" : nil,
            Self.state(row), Self.place(row), row.lastActivity.map { $0.relativeDescription },
        ].compactMap { $0 }.joined(separator: ", "))
    }
}

/// The same bounded, expandable link list in cards and session headers.
struct SessionLinkBadges: View {
    let links: [WorkLink]
    var primaryPR: String? = nil
    var prState: String? = nil
    var expandedHeight: CGFloat? = nil
    @State var expanded = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var visibleLinks: ArraySlice<WorkLink> { links.prefix(expanded ? 8 : 2) }

    var body: some View {
        if !links.isEmpty {
            if expanded, let expandedHeight {
                ScrollView { badgeGrid }
                    .frame(height: expandedHeight)
            } else {
                badgeGrid
            }
            if expanded, links.count > 8 {
                Text("Showing 8 of \(links.count) links")
                    .font(.caption)
                    .foregroundStyle(AppTheme.mutedText)
            }
            if links.count > 2 {
                Button {
                    withAnimation(.snappy) { expanded.toggle() }
                } label: {
                    Label(expanded ? "Show fewer links" : "Show \(min(links.count, 8) - 2) more links",
                          systemImage: expanded ? "chevron.up" : "chevron.down")
                        .font(.caption.weight(.medium))
                        .padding(.vertical, 4)
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("session-links-disclosure")
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            }
        }
    }

    private var badgeGrid: some View {
        // Adaptive columns keep long ticket references and Dynamic Type from
        // pushing the card outside a narrow phone screen.
        LazyVGrid(columns: [GridItem(.adaptive(minimum: typeSize.isAccessibilitySize ? 220 : 120), alignment: .leading)], alignment: .leading, spacing: 6) {
            ForEach(visibleLinks, id: \.url) { link in
                if let url = URL(string: link.url) {
                    Link(destination: url) {
                        HStack(spacing: 5) {
                            GlyphView(glyph: link.url == primaryPR ? .pr(PRGlyphState(prState)) : WorkLinkBadges.glyph(link), size: 14)
                            Text(WorkLinkBadges.shortLabel(link))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .font(.caption.monospaced())
                        .foregroundStyle(AppTheme.secondaryText)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(Surface.inset, in: Radius.smallShape)
                        .overlay { Radius.smallShape.strokeBorder(Surface.border, lineWidth: 1) }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(link.kind == .pr ? "Pull request" : "Ticket") \(link.label)")
                }
            }
        }
    }
}
