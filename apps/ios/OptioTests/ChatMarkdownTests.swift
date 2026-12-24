import XCTest
import SwiftUI
@testable import Optio

final class ChatMarkdownTests: XCTestCase {
    private func highlightedTokens(_ text: AttributedString) -> [String] {
        text.runs.compactMap { run in
            guard run.foregroundColor != nil, run.backgroundColor != nil,
                  run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true else { return nil }
            return String(text[run.range].characters)
        }
    }

    func testGoalAndSkillTokensPreserveLiteralPrompts() {
        let prompt = "  /goal Fix 🐛 with $ci-triage and $team:review_v2.\n\t/release.check verify **output**"
        let styled = ChatKeywords.literal(prompt)
        XCTAssertEqual(String(styled.characters), prompt)
        XCTAssertEqual(highlightedTokens(styled), ["/goal", "$ci-triage", "$team:review_v2", "/release.check"])
        let colors = styled.runs.compactMap(\.foregroundColor)
        XCTAssertEqual(colors.first, AppTheme.accent)
        XCTAssertNotEqual(colors.first, colors.last)

        let request = "Use the create_goal tool to set and pursue the following objective.\nCheck $build"
        XCTAssertEqual(highlightedTokens(ChatKeywords.literal(request)), ["create_goal", "$build"])
    }

    func testPathsShellAndCodeAreNotCommands() {
        let examples = [
            "/usr/bin/env or src/goal.ts and https://example.com/goal",
            #"Use $HOME $Path $GITHUB_TOKEN $1 ${var} $(echo) \$escaped $$dollars a$word {{$template}}"#,
            "See `$deploy`\n```sh\n/goal echo $secret\n```",
        ]
        for text in examples {
            XCTAssertEqual(ChatKeywords.literal(text), AttributedString(text))
        }
    }

    func testChatKeywordsRespectMarkdownIncludingCachedReplies() {
        let source = "Use *$deploy*, `$code` and [$link](https://example.com)."
        let styled = ChatMarkdownInline.attributed(source)
        XCTAssertEqual(highlightedTokens(styled), ["$deploy"])
        XCTAssertTrue(styled.runs.contains { $0.inlinePresentationIntent?.contains(.emphasized) == true })
        XCTAssertTrue(styled.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
        XCTAssertTrue(styled.runs.contains { $0.link?.host == "example.com" })
        XCTAssertEqual(ChatMarkdownInline.attributed(source), styled)
    }

    func testTableBetweenParagraphsWithAlignmentAndFormatting() {
        XCTAssertEqual(ChatMarkdownBlocks.parse("Before\n\n| Name | Status | Count |\n| :--- | :---: | ---: |\n| **Agent** | `ready` | 12 |\n\nAfter"), [
            .prose("Before"),
            .table(.init(headers: ["Name", "Status", "Count"], alignments: [.left, .center, .right], rows: [["**Agent**", "`ready`", "12"]])),
            .prose("After"),
        ])
    }

    func testOptionalOuterPipesAndRaggedRows() {
        XCTAssertEqual(ChatMarkdownBlocks.parse("Name | Count\n--- | ---\nA | 1 | extra\nB |"), [
            .table(.init(headers: ["Name", "Count"], alignments: [.left, .left], rows: [["A", "1"], ["B", ""]])),
        ])
    }

    func testEscapedPipesDoNotCreateColumns() {
        XCTAssertEqual(ChatMarkdownBlocks.parse("| A | B |\n| --- | --- |\n" + #"| a\|b | `c\|d` |"#), [
            .table(.init(headers: ["A", "B"], alignments: [.left, .left], rows: [["a|b", "`c|d`"]])),
        ])
    }

    func testTablesInsideCodeFencesStayCode() {
        XCTAssertEqual(ChatMarkdownBlocks.parse("```markdown\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```"),
                       [.code(language: "markdown", text: "| A | B |\n| --- | --- |\n| 1 | 2 |")])
        XCTAssertEqual(ChatMarkdownBlocks.parse("~~~~\nA | B\n--- | ---\n~~~~"), [.code(language: nil, text: "A | B\n--- | ---")])
    }

    func testIncompleteOrInvalidTablesRemainProse() {
        for source in [
            "    A | B\n    --- | ---",
            "A | B\n--- | nope",
            "A | B\n--- | --- | ---",
            "A | B\n| --",
            "Just **bold** text and `code`.",
        ] {
            XCTAssertEqual(ChatMarkdownBlocks.parse(source), [.prose(source)], source)
        }
    }

    func testStreamingAndMultipleTables() {
        let header = "| A | B |\n| --- | --- |"
        XCTAssertEqual(ChatMarkdownBlocks.parse(header), [.table(.init(headers: ["A", "B"], alignments: [.left, .left], rows: []))])
        let blocks = ChatMarkdownBlocks.parse(header + "\n| partial |\n\n" + header + "\n| done | yes |")
        // The blank line between them separates the tables; it is not a block of its own.
        XCTAssertEqual(blocks, [
            .table(.init(headers: ["A", "B"], alignments: [.left, .left], rows: [["partial", ""]])),
            .table(.init(headers: ["A", "B"], alignments: [.left, .left], rows: [["done", "yes"]])),
        ])
    }

    func testHeadingsRulesAndQuotes() {
        XCTAssertEqual(ChatMarkdownBlocks.parse("# Title\n\n### Sub **part**\nBody\n\n---\n> quoted\n> twice\nAfter"), [
            .heading(level: 1, text: "Title"),
            .heading(level: 3, text: "Sub **part**"),
            .prose("Body"),
            .rule,
            .quote("quoted\ntwice"),
            .prose("After"),
        ])
        // Not headings: no space after the hashes, a bare run of them, an issue number.
        for source in ["#hashtag", "#", "####### seven", "See #42 for details"] {
            XCTAssertEqual(ChatMarkdownBlocks.parse(source), [.prose(source)], source)
        }
        XCTAssertEqual(ChatMarkdownBlocks.parse("* * *"), [.rule])
    }

    func testListsKeepMarkersNestingAndContinuations() {
        XCTAssertEqual(ChatMarkdownBlocks.parse("Steps:\n- one\n  wrapped\n- two\n    - nested\n        * deeper\n- [x] done\n- [ ] todo\n\nAfter"), [
            .prose("Steps:"),
            .list([
                .init(marker: .bullet, level: 0, text: "one wrapped"),
                .init(marker: .bullet, level: 0, text: "two"),
                .init(marker: .bullet, level: 1, text: "nested"),
                .init(marker: .bullet, level: 2, text: "deeper"),
                .init(marker: .task(done: true), level: 0, text: "done"),
                .init(marker: .task(done: false), level: 0, text: "todo"),
            ]),
            .prose("After"),
        ])
        XCTAssertEqual(ChatMarkdownBlocks.parse("1. first\n\n2. second\n10) tenth"), [
            .list([
                .init(marker: .number(1), level: 0, text: "first"),
                .init(marker: .number(2), level: 0, text: "second"),
                .init(marker: .number(10), level: 0, text: "tenth"),
            ]),
        ])
        // Not lists: no space after the marker, a negative number, emphasis.
        for source in ["-5 degrees", "*emphasis* first", "1.5 seconds", "3.14"] {
            XCTAssertEqual(ChatMarkdownBlocks.parse(source), [.prose(source)], source)
        }
    }

    func testCodeFences() {
        XCTAssertEqual(ChatMarkdownBlocks.parse("Run:\n```sh\nnpm test\n\n# not a heading\n- not a list\n```\nDone"), [
            .prose("Run:"),
            .code(language: "sh", text: "npm test\n\n# not a heading\n- not a list"),
            .prose("Done"),
        ])
        // A reply still streaming: the fence is code to the end, never dropped.
        XCTAssertEqual(ChatMarkdownBlocks.parse("```swift\nlet a = 1"), [.code(language: "swift", text: "let a = 1")])
        // A longer fence holds shorter ones.
        XCTAssertEqual(ChatMarkdownBlocks.parse("````\n```\ninner\n```\n````"), [.code(language: nil, text: "```\ninner\n```")])
        // Inline code that happens to start a line is prose.
        XCTAssertEqual(ChatMarkdownBlocks.parse("```not a fence``` here"), [.prose("```not a fence``` here")])
    }

    func testNothingIsDropped() {
        let source = "Intro\n\n## Plan\n1. a\n2. b\n\n```\ncode\n```\n> note\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nEnd"
        let blocks = ChatMarkdownBlocks.parse(source)
        XCTAssertEqual(blocks.count, 7)
        XCTAssertEqual(ChatMarkdownBlocks.cached(source), blocks)
        for word in ["Intro", "Plan", "a", "b", "code", "note", "End"] {
            XCTAssertTrue(blocks.contains { "\($0)".contains(word) }, word)
        }
    }

    @MainActor
    func testCodeBlockScrollsSidewaysInsteadOfWrapping() {
        let line = String(repeating: "let value = compute(); ", count: 12)
        let host = UIHostingController(rootView: ChatMarkdown(text: "```swift\n\(line)\n```"))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 400))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.frame = window.bounds
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        func scrolls(_ view: UIView) -> [UIScrollView] {
            (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls)
        }
        let code = scrolls(host.view).first
        XCTAssertNotNil(code)
        if let code {
            XCTAssertLessThanOrEqual(code.bounds.width, 320, "the block stays inside the column")
            XCTAssertGreaterThan(code.contentSize.width, code.bounds.width, "a long line scrolls rather than wraps")
            XCTAssertLessThan(code.bounds.height, 80, "one line of code is one line tall")
        }
    }

    @MainActor
    func testWideTableFitsPhoneWithHorizontalScrolling() {
        let host = UIHostingController(rootView: ChatMarkdown(text: "| Name | Status | Notes |\n| --- | --- | --- |\n| Agent | Ready | A longer description that wraps within its column. |"))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 700))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.frame = window.bounds
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        func scrolls(_ view: UIView) -> [UIScrollView] {
            (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls)
        }
        let table = scrolls(host.view).first
        XCTAssertNotNil(table)
        if let table {
            XCTAssertLessThanOrEqual(table.bounds.width, 320)
            XCTAssertGreaterThan(table.contentSize.width, table.bounds.width)
            XCTAssertGreaterThan(table.bounds.height, 60)
        }
    }
}
