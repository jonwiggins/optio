import XCTest
@testable import Optio

/// The arithmetic the transcript's scroll view runs on: where the end is, and
/// where to put the reader when the rows are laid out again at another width.
final class TranscriptScrollTests: XCTestCase {
    private func scroll(offset: CGFloat, content: CGFloat, container: CGSize = CGSize(width: 390, height: 800),
                        top: CGFloat = 100, bottom: CGFloat = 120) -> TranscriptMetrics.Scroll {
        TranscriptMetrics.Scroll(offset: offset, content: CGSize(width: container.width, height: content), container: container,
                                 top: top, bottom: bottom, visibleMaxY: offset + container.height - bottom)
    }

    func testTheEndIsAboveTheDockAndTheKeyboard() {
        // 3000pt of rows in an 800pt view whose last 120pt are under the composer.
        XCTAssertTrue(scroll(offset: 2320, content: 3000).atEnd)
        XCTAssertTrue(scroll(offset: 2310, content: 3000).atEnd, "within a line of the end counts")
        XCTAssertFalse(scroll(offset: 2200, content: 3000).atEnd)
        // The keyboard takes another 300pt: the same offset is no longer the end.
        XCTAssertFalse(scroll(offset: 2320, content: 3000, bottom: 420).atEnd)
        XCTAssertTrue(scroll(offset: 2620, content: 3000, bottom: 420).atEnd)
    }

    func testDragWinsWhenKeyboardAndOutputChangeTogether() {
        let before = scroll(offset: 2620, content: 3000, bottom: 420)
        let dragged = scroll(offset: 2210, content: 3020)
        XCTAssertFalse(dragged.pinDuringGesture(from: before, pinned: true))
        let more = scroll(offset: 2210, content: 3120)
        XCTAssertFalse(more.pinDuringGesture(from: dragged, pinned: false))
        let returned = scroll(offset: 2440, content: 3120)
        XCTAssertTrue(returned.pinDuringGesture(from: more, pinned: false))
    }

    func testResizeAloneDoesNotRecaptureReaderDuringGesture() {
        let before = scroll(offset: 2320, content: 3000, bottom: 420)
        let resized = scroll(offset: 2320, content: 3000)
        XCTAssertFalse(resized.pinDuringGesture(from: before, pinned: false))
        XCTAssertTrue(before.pinDuringGesture(from: resized, pinned: true))
    }

    func testAShortConversationIsAlwaysAtItsEnd() {
        XCTAssertTrue(scroll(offset: -100, content: 200).atEnd)
    }

    func testAReflowKeepsThePlaceNotThePoints() {
        // Reading a third of the way through 3000pt; unfolded, the same rows take 1800pt.
        let narrow = scroll(offset: 900, content: 3000)
        let wide = scroll(offset: 900, content: 1800, container: CGSize(width: 669, height: 800))
        let target = wide.offset(matching: narrow)
        XCTAssertEqual((target + 100) / 1800, (900 + 100) / 3000, accuracy: 0.001, "the same fraction of the conversation is at the top")
        // And back again lands where it started.
        let back = scroll(offset: target, content: 3000).offset(matching: scroll(offset: target, content: 1800, container: CGSize(width: 669, height: 800)))
        XCTAssertEqual(back, 900, accuracy: 0.5)
    }

    func testAReflowNeverScrollsPastEitherEnd() {
        let top = scroll(offset: -100, content: 3000)
        XCTAssertEqual(scroll(offset: 0, content: 1800).offset(matching: top), -100, "at the top stays at the top")
        let nearEnd = scroll(offset: 2300, content: 3000)
        let wide = scroll(offset: 1100, content: 1800)
        XCTAssertLessThanOrEqual(wide.offset(matching: nearEnd), 1800 + 120 - 800)
    }

    // MARK: Row identity

    private func entry(_ text: String) -> AgentLogEntry {
        AgentLogEntry(taskId: "t", timestamp: "", type: .text, content: text, metadata: nil)
    }

    func testEarlierEntriesLandInFrontWithoutMovingIdentities() {
        let identity = TranscriptIdentity()
        let page = (10..<20).map { entry("m\($0)") }
        XCTAssertEqual(identity.origin(for: page), 0)
        XCTAssertEqual(identity.origin(for: page), 0, "asking twice changes nothing")

        // New output at the end: the first row is still the first row.
        let grown = page + [entry("m20")]
        XCTAssertEqual(identity.origin(for: grown), 0)

        // A page of ten earlier entries: what was row 0 is still row 0, now at index 10.
        let earlier = (0..<10).map { entry("m\($0)") } + grown
        XCTAssertEqual(identity.origin(for: earlier), -10)
        XCTAssertEqual(identity.origin(for: earlier), -10)
        let again = (-5..<0).map { entry("m\($0)") } + earlier
        XCTAssertEqual(identity.origin(for: again), -15)
    }

    func testAReplacedLogKeepsItsOrigin() {
        let identity = TranscriptIdentity()
        _ = identity.origin(for: [entry("a"), entry("b"), entry("c")])
        // A reconnect that returns a shorter, different log is not a page landing in front.
        XCTAssertEqual(identity.origin(for: [entry("x")]), 0)
        XCTAssertEqual(identity.origin(for: []), 0)
    }
}
