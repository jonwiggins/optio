import XCTest

/// The wide Work workspace (an open iPhone Duo, an iPad): the list with one
/// session beside it, a second opened next to the first, the list put away so
/// each takes a half, and the same thing still open after the screen changes
/// shape. Run it on a regular-width simulator against a dev server that has
/// two Local sessions:
///   TEST_RUNNER_OPTIO_UITEST_SERVER_URL=http://127.0.0.1:<port>
///   TEST_RUNNER_OPTIO_UITEST_ROW_A="<a session's title>"
///   TEST_RUNNER_OPTIO_UITEST_ROW_B="<another's>"
///   (optional TEST_RUNNER_OPTIO_UITEST_SHOT_DIR for PNGs, and
///   TEST_RUNNER_OPTIO_UITEST_CANVAS=669x951 or 951x669 to draw the app at an
///   open iPhone Duo's size on a 13-inch iPad simulator — `devCanvas()`)
final class WorkspaceUITests: XCTestCase {
    override func tearDown() {
        XCUIDevice.shared.orientation = .portrait
        super.tearDown()
    }

    @MainActor
    func testWorkRowOpensSessionAtTimestamp() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["OPTIO_UITEST_SERVER_URL"], let title = env["OPTIO_UITEST_ROW_A"] else {
            throw XCTSkip("set OPTIO_UITEST_SERVER_URL / _ROW_A")
        }
        let app = XCUIApplication()
        app.launchArguments = ["--optio-ui-test-server=\(server)"]
        app.launch()

        let work = app.buttons["Work"].firstMatch
        XCTAssertTrue(work.waitForExistence(timeout: 15))
        work.tap()
        let placeholder = app.descendants(matching: .any)["workspace-placeholder"].firstMatch
        guard placeholder.waitForExistence(timeout: 5) else {
            throw XCTSkip("this simulator is too narrow for the workspace")
        }
        _ = try row(title, in: app)
        // An ordinary tap on the age, outside the old title button.
        let cell = app.cells.containing(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        cell.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.25)).tap()
        let transcript = app.scrollViews["agent-transcript"].firstMatch
        XCTAssertTrue(transcript.waitForExistence(timeout: 10))
    }

    func testTwoSessionsSideBySide() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["OPTIO_UITEST_SERVER_URL"], let first = env["OPTIO_UITEST_ROW_A"], let second = env["OPTIO_UITEST_ROW_B"] else {
            throw XCTSkip("set OPTIO_UITEST_SERVER_URL / _ROW_A / _ROW_B")
        }
        let canvas = env["OPTIO_UITEST_CANVAS"]
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--optio-ui-test-server=\(server)"]
        if let canvas { app.launchArguments.append("--optio-dev-canvas=\(canvas)") }
        app.launch()
        if canvas != nil {
            // Xcode 27 sometimes starts the app without its arguments: without
            // the canvas this would pass at the simulator's own size instead.
            let marker = app.descendants(matching: .any)["dev-canvas"].firstMatch
            var launches = 1
            while !marker.waitForExistence(timeout: 4), launches < 4 {
                app.terminate()
                app.launch()
                launches += 1
            }
            XCTAssertTrue(marker.exists, "the app never started with its canvas argument")
        }
        let tab = app.tabBars.buttons["Work"].firstMatch
        if tab.waitForExistence(timeout: 10) { tab.tap() } else { app.buttons["Work"].firstMatch.tap() }

        let placeholder = app.descendants(matching: .any)["workspace-placeholder"].firstMatch
        guard placeholder.waitForExistence(timeout: 15) else {
            throw XCTSkip("this simulator is too narrow for the workspace")
        }
        save(app, "1-list-and-placeholder", env)

        // A tap opens it beside the list, which stays.
        try row(first, in: app).tap()
        let panes = app.descendants(matching: .any).matching(identifier: "workspace-pane")
        XCTAssertTrue(app.scrollViews["agent-transcript"].firstMatch.waitForExistence(timeout: 15), "the session did not open beside the list")
        XCTAssertFalse(placeholder.exists)
        XCTAssertTrue(app.buttons["workspace-hide-list"].exists, "the list should still be showing")
        save(app, "2-one-pane", env)

        // The split button on another row opens it next to the first.
        let cell = app.cells.containing(NSPredicate(format: "label CONTAINS %@", second)).firstMatch
        let beside = cell.buttons["work-row-open-beside"].firstMatch
        if !beside.exists { app.collectionViews.firstMatch.swipeUp() }
        XCTAssertTrue(beside.waitForExistence(timeout: 5), "no Open beside button on the second row")
        beside.tap()
        XCTAssertTrue(app.scrollViews.matching(identifier: "agent-transcript").element(boundBy: 1).waitForExistence(timeout: 15),
                      "two conversations should be showing")
        sleep(2)
        save(app, "3-two-panes", env)

        // Each pane is a column of the same width, edge to edge when the list is away.
        let frames = (0..<2).map { app.scrollViews.matching(identifier: "agent-transcript").element(boundBy: $0).frame }
        XCTAssertEqual(frames[0].width, frames[1].width, accuracy: 2, "the two panes should be equal columns")
        XCTAssertGreaterThan(frames[1].minX, frames[0].minX)

        // Turned on its side, both are still open.
        if canvas == nil {
            XCUIDevice.shared.orientation = .landscapeLeft
            sleep(2)
            XCTAssertTrue(app.scrollViews.matching(identifier: "agent-transcript").element(boundBy: 1).exists, "rotation lost a pane")
            save(app, "4-two-panes-landscape", env)
            XCUIDevice.shared.orientation = .portrait
            sleep(2)
        }

        // The keyboard comes up in one pane without disturbing the other, and goes away on request.
        let field = app.textFields.matching(NSPredicate(format: "placeholderValue == %@", "Message the agent")).element(boundBy: 1)
        if field.exists {
            field.tap()
            let hide = app.buttons["composer-hide-keyboard"].firstMatch
            XCTAssertTrue(hide.waitForExistence(timeout: 5), "no way to put the keyboard away")
            sleep(1)
            save(app, "5-keyboard", env)
            hide.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "the keyboard stayed up")
        }

        // Closing one leaves the other, with the whole width or the list back beside it.
        app.buttons.matching(identifier: "workspace-close-pane").firstMatch.tap()
        sleep(1)
        XCTAssertEqual(app.scrollViews.matching(identifier: "agent-transcript").count, 1)
        save(app, "6-one-left", env)
        app.buttons.matching(identifier: "workspace-close-pane").firstMatch.tap()
        XCTAssertTrue(placeholder.waitForExistence(timeout: 5), "closing the last pane should bring the list and placeholder back")
        _ = panes.count
    }

    private func row(_ title: String, in app: XCUIApplication) throws -> XCUIElement {
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        _ = app.collectionViews.firstMatch.waitForExistence(timeout: 15)
        // The list is lazy: a row further down has no element until it scrolls in.
        for _ in 0..<6 where !row.exists { app.collectionViews.firstMatch.swipeUp() }
        XCTAssertTrue(row.waitForExistence(timeout: 5), "row \(title) not found")
        return row
    }

    private func save(_ app: XCUIApplication, _ name: String, _ env: [String: String]) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["OPTIO_UITEST_SHOT_DIR"] {
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent(name + ".png"))
        }
    }
}
