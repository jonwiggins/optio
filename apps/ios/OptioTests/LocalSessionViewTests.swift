import XCTest
@testable import Optio

/// Mirrors `apps/web/src/components/local/session-view.test.ts`, with the
/// phone's rule: the transcript is the default whenever there is one, live or not.
final class LocalSessionViewTests: XCTestCase {
    private typealias R = LocalSessionViewRule

    func testHonorsExplicitChoice() {
        XCTAssertEqual(R.resolve(choice: .screen, hasTranscript: true, loaded: true), .screen)
        XCTAssertEqual(R.resolve(choice: .transcript, hasTranscript: false, loaded: false), .transcript)
    }

    func testWaitsForTranscriptFetchBeforeDeciding() {
        XCTAssertNil(R.resolve(choice: nil, hasTranscript: false, loaded: false))
    }

    func testPrefersTranscriptWhileLiveAndWhenFinished() {
        XCTAssertEqual(R.resolve(choice: nil, hasTranscript: true, loaded: true), .transcript)
    }

    func testFallsBackToScreenWithoutTranscript() {
        // A plain shell, or an agent that hasn't said anything yet.
        XCTAssertEqual(R.resolve(choice: nil, hasTranscript: false, loaded: true), .screen)
    }

    // MARK: Resume chat (terminal-pane.tsx `canResume`)

    private func terminal(_ spec: LocalTerminalSpec, state: LocalTerminalState, sessionId: String?) -> LocalTerminal {
        LocalTerminal(id: "t", hostId: "h", title: "Fix login", dir: "/repo", spec: spec, state: state,
                      attentionState: .idle, spawnedBy: .manual, agentSessionId: sessionId, links: [],
                      createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z")
    }

    func testResumeIsOfferedForFinishedClaudeAndCodexSessionsWithASessionId() {
        let claude = LocalTerminalSpec.agent(.init(agent: .claudeCode))
        let codex = LocalTerminalSpec.agent(.init(agent: .codex))
        XCTAssertTrue(LocalPresentation.canResume(terminal(claude, state: .exited, sessionId: "s1")))
        XCTAssertTrue(LocalPresentation.canResume(terminal(codex, state: .exited, sessionId: "s1")))
        XCTAssertFalse(LocalPresentation.canResume(terminal(claude, state: .running, sessionId: "s1")))
        XCTAssertFalse(LocalPresentation.canResume(terminal(claude, state: .exited, sessionId: nil)))
        XCTAssertFalse(LocalPresentation.canResume(terminal(.agent(.init(agent: .gemini)), state: .exited, sessionId: "s1")))
        XCTAssertFalse(LocalPresentation.canResume(terminal(.shell, state: .exited, sessionId: "s1")))
    }

    /// The stream's local state updates copy the row: the agent's session id
    /// (and the rest) must survive, or Resume vanishes until the next poll.
    func testStreamCopyKeepsTheSessionId() {
        let t = terminal(.agent(.init(agent: .claudeCode)), state: .running, sessionId: "s1")
        let exited = LocalTerminal(copy: t, state: .exited, exitCode: 0)
        XCTAssertEqual(exited.agentSessionId, "s1")
        XCTAssertTrue(LocalPresentation.canResume(exited))
    }
}
