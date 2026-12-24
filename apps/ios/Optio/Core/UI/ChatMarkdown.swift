import SwiftUI

/// An agent's reply, laid out block by block: prose with inline formatting,
/// headings, lists with hanging indents, fenced code that scrolls sideways
/// instead of wrapping, quotes, rules and pipe tables. Wide blocks (code,
/// tables) scroll inside themselves, so the conversation never grows wider than
/// its column.
struct ChatMarkdown: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(ChatMarkdownBlocks.cached(text).enumerated()), id: \.offset) { _, block in
                switch block {
                case .prose(let source):
                    Text(ChatMarkdownInline.attributed(source))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                case .heading(let level, let source):
                    Text(ChatMarkdownInline.attributed(source))
                        .font(level <= 1 ? .title3.weight(.semibold) : level == 2 ? .headline : .subheadline.weight(.semibold))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, level <= 2 ? 4 : 0)
                        .accessibilityAddTraits(.isHeader)
                case .list(let items):
                    ChatMarkdownList(items: items)
                case .code(let language, let source):
                    ChatMarkdownCode(language: language, source: source)
                case .quote(let source):
                    HStack(alignment: .top, spacing: 10) {
                        Capsule().fill(Surface.border).frame(width: 3)
                        Text(ChatMarkdownInline.attributed(source))
                            .foregroundStyle(AppTheme.secondaryText)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                case .rule:
                    Divider().padding(.vertical, 2)
                case .table(let table):
                    ChatMarkdownTable(table: table)
                }
            }
        }
        .font(.body)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Inline Markdown (bold, italic, code, links, strikethrough) as an attributed
/// string. Parsed once per source: a live transcript re-renders every few
/// seconds and its replies don't change.
enum ChatMarkdownInline {
    // Bridging through NSAttributedString loses SwiftUI's adaptive colors.
    private final class Cached {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    private static let cache: NSCache<NSString, Cached> = {
        let cache = NSCache<NSString, Cached>()
        cache.countLimit = 2000
        return cache
    }()

    static func attributed(_ source: String) -> AttributedString {
        let key = source as NSString
        if let hit = cache.object(forKey: key) { return hit.value }
        let parsed = (try? AttributedString(
            markdown: source,
            options: .init(allowsExtendedAttributes: false, interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible)
        )) ?? AttributedString(source)
        let styled = ChatKeywords.highlighted(parsed)
        cache.setObject(Cached(styled), forKey: key)
        return styled
    }
}

private struct ChatMarkdownList: View {
    let items: [ChatMarkdownBlocks.ListItem]
    @ScaledMetric(relativeTo: .body) private var indent: CGFloat = 18

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    marker(item.marker)
                    Text(ChatMarkdownInline.attributed(item.text))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, CGFloat(item.level) * indent)
                .accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder private func marker(_ marker: ChatMarkdownBlocks.Marker) -> some View {
        switch marker {
        case .bullet:
            Text("•").foregroundStyle(AppTheme.secondaryText).frame(minWidth: 10, alignment: .center)
        case .number(let n):
            Text("\(n).").monospacedDigit().foregroundStyle(AppTheme.secondaryText).frame(minWidth: 18, alignment: .trailing)
        case .task(let done):
            Image(systemName: done ? "checkmark.square.fill" : "square")
                .font(.footnote)
                .foregroundStyle(done ? AnyShapeStyle(AppTheme.accent) : AnyShapeStyle(AppTheme.secondaryText))
                .accessibilityLabel(done ? "Done" : "To do")
        }
    }
}

/// Fenced code: mono, never wrapped (it scrolls sideways), with a copy control.
private struct ChatMarkdownCode: View {
    let language: String?
    let source: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Spacing.s) {
                Text(language ?? "code")
                    .font(.caption2.monospaced())
                    .foregroundStyle(AppTheme.mutedText)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Button {
                    UIPasteboard.general.string = source
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "square.on.square")
                        .labelStyle(.iconOnly)
                        .font(.caption)
                        .foregroundStyle(copied ? Tone.success.textStyle : AnyShapeStyle(AppTheme.secondaryText))
                        .frame(width: 32, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied" : "Copy code")
            }
            .padding(.leading, Spacing.m)
            .padding(.trailing, Spacing.xs)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(source)
                    .font(.system(.footnote, design: .monospaced))
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(.horizontal, Spacing.m)
                    .padding(.bottom, Spacing.m)
            }
        }
        .background(Surface.inset, in: Radius.smallShape)
        .overlay { Radius.smallShape.strokeBorder(Surface.border, lineWidth: 0.5) }
        .accessibilityIdentifier("markdown-code")
        .sensoryFeedback(.success, trigger: copied) { _, now in now }
    }
}

private struct ChatMarkdownTable: View {
    let table: ChatMarkdownBlocks.Table
    @ScaledMetric(relativeTo: .body) private var cellWidth = 160

    var body: some View {
        ScrollView(.horizontal) {
            Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                row(table.headers, header: true)
                ForEach(table.rows.indices, id: \.self) { index in
                    row(table.rows[index], header: false)
                        .background(index.isMultiple(of: 2) ? Surface.inset.opacity(0.45) : Surface.card)
                }
            }
            // A horizontal scroller must take the grid's full wrapped height.
            .fixedSize(horizontal: false, vertical: true)
            .clipShape(Radius.smallShape)
            .overlay(Radius.smallShape.strokeBorder(Color(.separator), lineWidth: 0.5))
            .padding(.bottom, 6)
        }
        .accessibilityIdentifier("markdown-table")
        .accessibilityHint("Scroll horizontally to read more columns")
    }

    private func row(_ cells: [String], header: Bool) -> some View {
        GridRow(alignment: .top) {
            ForEach(table.headers.indices, id: \.self) { column in
                let alignment = table.alignments[column]
                Text(ChatMarkdownInline.attributed(cells[column]))
                    .font(.subheadline)
                    .fontWeight(header ? .semibold : .regular)
                    .multilineTextAlignment(alignment == .center ? .center : alignment == .right ? .trailing : .leading)
                    .frame(width: cellWidth, alignment: alignment == .center ? .center : alignment == .right ? .trailing : .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(10)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .background(header ? Color(.tertiarySystemFill) : Color.clear)
                    .overlay(Rectangle().stroke(Color(.separator), lineWidth: 0.5))
                    .accessibilityAddTraits(header ? .isHeader : [])
            }
        }
    }
}

/// Block-level Markdown, deliberately small: what agent replies actually use.
/// A table needs a matching delimiter row; a fence that never closes (a reply
/// still streaming) is code to its end; anything unrecognised stays prose, so
/// nothing an agent writes is ever dropped.
enum ChatMarkdownBlocks {
    enum Alignment: Equatable { case left, center, right }
    struct Table: Equatable {
        let headers: [String]
        let alignments: [Alignment]
        let rows: [[String]]
    }
    enum Marker: Equatable {
        case bullet
        case number(Int)
        case task(done: Bool)
    }
    struct ListItem: Equatable {
        let marker: Marker
        /// Nesting depth, from the item's indentation (0 = top level).
        let level: Int
        var text: String
    }
    enum Block: Equatable {
        case prose(String)
        case heading(level: Int, text: String)
        case list([ListItem])
        case code(language: String?, text: String)
        case quote(String)
        case rule
        case table(Table)
    }

    private final class Parsed {
        let blocks: [Block]
        init(_ blocks: [Block]) { self.blocks = blocks }
    }

    private static let cache: NSCache<NSString, Parsed> = {
        let cache = NSCache<NSString, Parsed>()
        cache.countLimit = 600
        return cache
    }()

    /// `parse`, remembered per source: rows re-render on every poll of a live session.
    static func cached(_ source: String) -> [Block] {
        let key = source as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let blocks = parse(source)
        cache.setObject(Parsed(blocks), forKey: key)
        return blocks
    }

    static func parse(_ source: String) -> [Block] {
        let lines = source.components(separatedBy: "\n")
        var blocks: [Block] = []
        var prose: [String] = []
        var index = 0

        func flush() {
            // Blank lines at a block's edge are spacing the layout already provides.
            while let first = prose.first, first.trimmingCharacters(in: .whitespaces).isEmpty { prose.removeFirst() }
            while let last = prose.last, last.trimmingCharacters(in: .whitespaces).isEmpty { prose.removeLast() }
            if !prose.isEmpty { blocks.append(.prose(prose.joined(separator: "\n"))) }
            prose.removeAll()
        }

        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if let open = fence(trimmed) {
                flush()
                var body: [String] = []
                index += 1
                while index < lines.count {
                    let candidate = lines[index].trimmingCharacters(in: .whitespaces)
                    if let close = fence(candidate), close.marker == open.marker, close.count >= open.count, close.info.isEmpty {
                        index += 1
                        break
                    }
                    body.append(lines[index])
                    index += 1
                }
                blocks.append(.code(language: open.info.isEmpty ? nil : open.info, text: body.joined(separator: "\n")))
                continue
            }

            if index + 1 < lines.count,
               let headers = cells(line), let separators = cells(lines[index + 1]),
               headers.count == separators.count,
               separators.allSatisfy({ $0.range(of: "^:?-+:?$", options: .regularExpression) != nil }) {
                flush()
                let alignments: [Alignment] = separators.map {
                    $0.hasSuffix(":") ? ($0.hasPrefix(":") ? .center : .right) : .left
                }
                index += 2
                var rows: [[String]] = []
                while index < lines.count, let values = cells(lines[index]),
                      fence(lines[index].trimmingCharacters(in: .whitespaces)) == nil {
                    // GFM pads missing cells and ignores excess cells.
                    rows.append(Array((values + Array(repeating: "", count: headers.count)).prefix(headers.count)))
                    index += 1
                }
                blocks.append(.table(Table(headers: headers, alignments: alignments, rows: rows)))
                continue
            }

            if let heading = heading(trimmed), !line.hasPrefix("    ") {
                flush()
                blocks.append(heading)
                index += 1
                continue
            }

            if isRule(trimmed), !line.hasPrefix("    ") {
                flush()
                blocks.append(.rule)
                index += 1
                continue
            }

            if trimmed.hasPrefix(">") {
                flush()
                var quoted: [String] = []
                while index < lines.count {
                    let candidate = lines[index].trimmingCharacters(in: .whitespaces)
                    guard candidate.hasPrefix(">") else { break }
                    quoted.append(String(candidate.dropFirst()).trimmingCharacters(in: .whitespaces))
                    index += 1
                }
                blocks.append(.quote(quoted.joined(separator: "\n")))
                continue
            }

            if listItem(line) != nil {
                flush()
                var items: [ListItem] = []
                while index < lines.count {
                    if let item = listItem(lines[index]) {
                        items.append(item)
                    } else if lines[index].trimmingCharacters(in: .whitespaces).isEmpty {
                        // A blank line stays in the list only when another item follows it.
                        guard index + 1 < lines.count, listItem(lines[index + 1]) != nil else { break }
                    } else if lines[index].hasPrefix(" ") || lines[index].hasPrefix("\t"), !items.isEmpty,
                              fence(lines[index].trimmingCharacters(in: .whitespaces)) == nil {
                        // An indented line continues the item above it.
                        items[items.count - 1].text += " " + lines[index].trimmingCharacters(in: .whitespaces)
                    } else {
                        break
                    }
                    index += 1
                }
                blocks.append(.list(normalized(items)))
                continue
            }

            prose.append(line)
            index += 1
        }
        flush()
        return blocks
    }

    // MARK: Line classifiers

    private static func fence(_ trimmed: String) -> (marker: Character, count: Int, info: String)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        let count = trimmed.prefix(while: { $0 == first }).count
        guard count >= 3 else { return nil }
        let info = trimmed.dropFirst(count).trimmingCharacters(in: .whitespaces)
        // A backtick fence's info string can't hold a backtick: that is inline code.
        if first == "`", info.contains("`") { return nil }
        return (first, count, info)
    }

    private static func heading(_ trimmed: String) -> Block? {
        let hashes = trimmed.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(hashes) else { return nil }
        let rest = trimmed.dropFirst(hashes)
        guard rest.first == " " else { return nil }
        let text = rest.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return .heading(level: hashes, text: text)
    }

    private static func isRule(_ trimmed: String) -> Bool {
        guard let first = trimmed.first, first == "-" || first == "*" || first == "_" else { return false }
        let marks = trimmed.filter { $0 != " " }
        return marks.count >= 3 && marks.allSatisfy { $0 == first }
    }

    private static func listItem(_ line: String) -> ListItem? {
        let indent = line.prefix(while: { $0 == " " || $0 == "\t" }).reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
        let body = line.drop(while: { $0 == " " || $0 == "\t" })
        guard let first = body.first else { return nil }
        if first == "-" || first == "*" || first == "+" {
            let rest = body.dropFirst()
            guard rest.first == " " else { return nil }
            var text = rest.trimmingCharacters(in: .whitespaces)
            guard !text.isEmpty, !isRule(String(body)) else { return nil }
            for (prefix, done) in [("[ ] ", false), ("[x] ", true), ("[X] ", true)] where text.hasPrefix(prefix) {
                text.removeFirst(prefix.count)
                return ListItem(marker: .task(done: done), level: indent, text: text)
            }
            return ListItem(marker: .bullet, level: indent, text: text)
        }
        let digits = body.prefix(while: \.isNumber)
        guard !digits.isEmpty, digits.count <= 9, let number = Int(digits) else { return nil }
        let rest = body.dropFirst(digits.count)
        guard let delimiter = rest.first, delimiter == "." || delimiter == ")", rest.dropFirst().first == " " else { return nil }
        let text = rest.dropFirst().trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return ListItem(marker: .number(number), level: indent, text: text)
    }

    /// Indentation in spaces → nesting depth: each distinct, deeper indent is one level.
    private static func normalized(_ items: [ListItem]) -> [ListItem] {
        var stack: [Int] = []
        return items.map { item in
            while let last = stack.last, item.level < last { stack.removeLast() }
            if stack.last != item.level { stack.append(item.level) }
            return ListItem(marker: item.marker, level: min(stack.count - 1, 4), text: item.text)
        }
    }

    private static func cells(_ line: String) -> [String]? {
        // Four-space indentation belongs to code, not a top-level table.
        guard !line.hasPrefix("    "), !line.hasPrefix("\t") else { return nil }
        let source = line.trimmingCharacters(in: .whitespaces)
        guard !source.isEmpty else { return nil }
        var values: [String] = []
        var value = ""
        var escaped = false
        var hasPipe = false
        for character in source {
            if escaped {
                // Escaped pipes are content, including inside inline code.
                if character == "|" { value.removeLast() }
                value.append(character)
                escaped = false
            } else if character == "\\" {
                value.append(character)
                escaped = true
            } else if character == "|" {
                values.append(value)
                value = ""
                hasPipe = true
            } else { value.append(character) }
        }
        guard hasPipe else { return nil }
        values.append(value)
        if values.first == "" { values.removeFirst() }
        if values.last == "" { values.removeLast() }
        guard !values.isEmpty else { return nil }
        return values.map { $0.trimmingCharacters(in: .whitespaces) }
    }
}
