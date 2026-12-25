import XCTest

/// A conversation stays where the reader left it. Opened, it is at its end and
/// stays there through everything that lays the rows out again: a rotation (a
/// fold or unfold changes the width the same way), the keyboard, a trip to the
/// background. Scrolled up, it stays up, and a hard fling never leaves the
/// screen without rows (the old lazy transcript could come to rest on blank
/// space until the next touch).
///
/// Runs against the dev lab (see the README's "Testing the layout"):
///   TEST_RUNNER_OPTIO_UITEST_SERVER_URL=http://127.0.0.1:4972
///   TEST_RUNNER_OPTIO_UITEST_ROW_A="Polish the checkout experience"   a long agent session
///   (optional TEST_RUNNER_OPTIO_UITEST_SHOT_DIR for PNGs)
final class TranscriptPinUITests: XCTestCase {
    private var app: XCUIApplication!
    private var shots = 0

    override func setUpWithError() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        guard let server = env["OPTIO_UITEST_SERVER_URL"], let title = env["OPTIO_UITEST_ROW_A"] else {
            throw XCTSkip("set OPTIO_UITEST_SERVER_URL / _ROW_A")
        }
        app = XCUIApplication()
        // Arguments, not environment: Xcode relaunches the app without the latter.
        app.launchArguments = ["--optio-ui-test-server=\(server)"]
        app.launch()
        let tab = app.tabBars.buttons["Work"]
        XCTAssertTrue(tab.waitForExistence(timeout: 15), "Work tab not found")
        tab.tap()
        let list = app.collectionViews.firstMatch
        XCTAssertTrue(list.waitForExistence(timeout: 15))
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        // The Work list is lazy: a row further down has no element until it scrolls in.
        for _ in 0..<6 where !row.waitForExistence(timeout: 2) { list.swipeUp() }
        XCTAssertTrue(row.exists, "row \(title) not found")
        row.tap()
        XCTAssertTrue(log.waitForExistence(timeout: 15), "the conversation did not open")
        sleep(2)
    }

    override func tearDown() {
        XCUIDevice.shared.orientation = .portrait
    }

    private var log: XCUIElement { app.scrollViews["agent-transcript"] }
    private var jump: XCUIElement { app.buttons["Scroll to the end"].firstMatch }

    func testStaysAtTheEndThroughEveryRelayout() {
        save("1-opened")
        XCTAssertFalse(jump.exists, "opens at the end")

        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(2)
        save("2-landscape")
        XCTAssertFalse(jump.exists, "still at the end after the width changed")
        assertShowsRows("landscape")
        XCUIDevice.shared.orientation = .portrait
        sleep(2)
        XCTAssertFalse(jump.exists, "and after it changed back")

        let field = app.textFields.firstMatch.exists ? app.textFields.firstMatch : app.textViews.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5), "composer not found")
        field.tap()
        let hide = app.buttons["composer-hide-keyboard"]
        XCTAssertTrue(hide.waitForExistence(timeout: 5), "typing shows a way to put the keyboard away")
        sleep(1)
        save("3-keyboard")
        XCTAssertFalse(jump.exists, "the keyboard pushes the end of the conversation up with it")
        hide.tap()
        XCTAssertTrue(hide.waitForNonExistence(timeout: 5), "the keyboard is put away")
        XCTAssertEqual(app.keyboards.count, 0)
        sleep(1)
        XCTAssertFalse(jump.exists, "still at the end with the keyboard gone")

        XCUIDevice.shared.press(.home)
        sleep(2)
        app.activate()
        sleep(2)
        save("4-foreground")
        XCTAssertFalse(jump.exists, "still at the end after the background")
        assertShowsRows("foreground")
    }

    func testDragDismissesKeyboardAndLetsReaderScrollBack() {
        let field = app.textFields.firstMatch.exists ? app.textFields.firstMatch : app.textViews.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        let hide = app.buttons["composer-hide-keyboard"]
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        log.swipeDown()
        XCTAssertTrue(hide.waitForNonExistence(timeout: 5))
        XCTAssertEqual(app.keyboards.count, 0)
        log.swipeDown()
        XCTAssertTrue(jump.waitForExistence(timeout: 4))
        assertShowsRows("after dismissing the keyboard")
        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 4))
    }

    func testAReaderWhoScrolledUpIsLeftThere() {
        log.swipeDown(velocity: .fast)
        log.swipeDown(velocity: .fast)
        XCTAssertTrue(jump.waitForExistence(timeout: 3), "scrolled up: the way back shows")

        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(2)
        save("5-reading-landscape")
        XCTAssertTrue(jump.exists, "a width change doesn't throw a reader to the end")
        assertShowsRows("reading, landscape")
        XCUIDevice.shared.orientation = .portrait
        sleep(2)
        XCTAssertTrue(jump.exists)
        assertShowsRows("reading, portrait")

        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 4), "the jump reaches the end")
    }

    func testFlingsNeverLandOnBlankSpace() {
        let earlier = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "earlier messages")).firstMatch
        for round in 0..<3 {
            for fling in 0..<12 where !(earlier.exists && earlier.isHittable) {
                log.swipeDown(velocity: .fast)
                // Straight after the gesture, while it is still decelerating.
                assertShowsRows("round \(round), fling \(fling)")
            }
            guard earlier.exists, earlier.isHittable else { break }
            let anchor = firstVisibleRow()
            earlier.tap()
            sleep(1)
            save("6-earlier-\(round)")
            assertShowsRows("after loading earlier messages (\(round))")
            if let anchor {
                XCTAssertTrue(visibleRows().contains { $0.label == anchor }, "the row being read is still on screen once earlier ones land above it")
            }
        }
        for fling in 0..<4 {
            log.swipeUp(velocity: .fast)
            assertShowsRows("down \(fling)")
        }
        if jump.exists { jump.tap() }
        XCTAssertTrue(jump.waitForNonExistence(timeout: 4))
        assertShowsRows("back at the end")
    }

    // MARK: Helpers

    /// The text on screen inside the transcript right now, top to bottom. One
    /// snapshot of the tree: asking for each element in turn takes minutes.
    private func visibleRows() -> [(label: String, frame: CGRect)] {
        guard let root = try? log.snapshot() else { return [] }
        let bounds = root.frame
        var rows: [(label: String, frame: CGRect)] = []
        func walk(_ node: XCUIElementSnapshot) {
            if node.elementType == .staticText, !node.label.isEmpty, node.frame.height > 0, bounds.intersects(node.frame) {
                rows.append((node.label, node.frame))
            }
            node.children.forEach(walk)
        }
        walk(root)
        return rows.sorted { $0.frame.minY < $1.frame.minY }
    }

    private func firstVisibleRow() -> String? {
        let frame = log.frame
        // Something well inside the screen, so a few points of drift don't lose it.
        return visibleRows().first { $0.frame.minY > frame.minY + 160 && $0.frame.maxY < frame.maxY - 200 && $0.label.count > 12 }?.label
    }

    private func assertShowsRows(_ when: String, file: StaticString = #filePath, line: UInt = #line) {
        let rows = visibleRows()
        if rows.isEmpty { save("blank-\(when)") }
        XCTAssertFalse(rows.isEmpty, "the conversation is blank: \(when)", file: file, line: line)
    }

    private func save(_ name: String) {
        shots += 1
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["OPTIO_UITEST_SHOT_DIR"] {
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
