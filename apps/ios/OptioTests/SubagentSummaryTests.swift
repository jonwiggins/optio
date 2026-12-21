import SwiftUI
import XCTest
@testable import Optio

final class SubagentSummaryTests: XCTestCase {
    func testUsageAndRecordedSpan() {
        let agent = SessionSubagent(id: "child", runtime: .codex, name: "Read docs", status: .completed,
                                     startedAt: "2026-12-18T09:00:00Z", lastActivityAt: "2026-12-18T09:00:25Z",
                                     entryCount: 3, toolCalls: 1, usage: .object([
                                         "model": .string("test-model"), "costUsd": .double(0.003),
                                         "inputTokens": .int(200), "outputTokens": .int(10),
                                         "cacheReadTokens": .int(90), "cacheWriteTokens": .int(5),
                                     ]))
        let summary = SubagentSummary(agent: agent)
        XCTAssertEqual(summary.model, "test-model")
        XCTAssertEqual(summary.metrics, "1 tool call · 305 tokens · 25s")
        XCTAssertEqual(summary.cost, "<$0.01")
    }

    func testPendingUsage() {
        let agent = SessionSubagent(id: "child", runtime: .claude, name: "Review", status: .running,
                                     entryCount: 0, toolCalls: 0)
        let summary = SubagentSummary(agent: agent)
        XCTAssertEqual(summary.model, "Claude Code")
        XCTAssertEqual(summary.metrics, "0 tool calls")
        XCTAssertNil(summary.cost)
    }
}


extension SubagentSummaryTests {
    @MainActor
    func testPickerAtNarrowWidth() throws {
        let parent = SessionSubagent(id: "a", runtime: .claude, name: "Check the keyboard layout", status: .completed,
                                     entryCount: 6, toolCalls: 2)
        let agent = SessionSubagent(id: "b", parentId: "a", runtime: .codex, name: "Review session recovery", status: .running,
                                    entryCount: 12, toolCalls: 8, usage: .object([
                                        "model": .string("gpt-6.2-sol"), "costUsd": .double(0.12),
                                        "inputTokens": .int(20000), "outputTokens": .int(3000),
                                        "cacheReadTokens": .int(10000), "cacheWriteTokens": .int(1000),
                                    ]))
        let view = SubagentPicker(agents: [parent, agent], current: agent, selection: .constant(agent.id))
            .padding().frame(width: 320).background(Surface.page)
        let image = try XCTUnwrap(ImageRenderer(content: view).uiImage)
        XCTAssertLessThan(image.size.height, 220)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("picker.png")
        try image.pngData()?.write(to: url)
        print("PICKER_PREVIEW", url.path)
    }
}
