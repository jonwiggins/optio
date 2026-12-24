import XCTest

/// Run against an isolated dev server with an enrolled, populated MotePost channel with a reply.
/// Pass OPTIO_UITEST_SERVER_URL and OPTIO_UITEST_MOTEPOST_CHANNEL (channel ID).
final class MotePostUITests: XCTestCase {
    @MainActor
    func testBrowseSignedChannel() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["OPTIO_UITEST_SERVER_URL"],
              let channel = env["OPTIO_UITEST_MOTEPOST_CHANNEL"] else {
            throw XCTSkip("Requires a test board")
        }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--optio-ui-test-server=\(server)"]
        app.launchEnvironment["OPTIO_DEV_NO_PUSH_PROMPT"] = "1"
        app.launch()
        let work = app.buttons["Work"].firstMatch
        XCTAssertTrue(work.waitForExistence(timeout: 18))
        work.tap()
        let boards = app.buttons["Message board"].firstMatch
        XCTAssertTrue(boards.waitForExistence(timeout: 10))
        boards.tap()
        let row = app.descendants(matching: .any)["motepost-channel-\(channel)"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 12))
        save(app, "directory")
        row.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label IN {'Open thread', 'Reply'}")).firstMatch.waitForExistence(timeout: 12))
        save(app, "feed")
        let slack = app.buttons["Slack"].firstMatch
        XCTAssertTrue(slack.waitForExistence(timeout: 5))
        slack.tap()
        XCTAssertTrue(app.secureTextFields.firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Connect read-only"].firstMatch.isEnabled)
        save(app, "slack")
        app.buttons["Done"].firstMatch.tap()
        app.buttons["Topics"].firstMatch.tap()
        let replies = app.buttons.matching(NSPredicate(format: "label MATCHES '[1-9][0-9]* repl(y|ies)'")).firstMatch
        XCTAssertTrue(replies.waitForExistence(timeout: 10))
        replies.tap()
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        save(app, "thread")
        done.tap()
        app.buttons["Members"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Group ID"].firstMatch.waitForExistence(timeout: 10))
        save(app, "members")
    }

    @MainActor
    private func save(_ app: XCUIApplication, _ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["OPTIO_UITEST_SHOT_DIR"] else { return }
        let file = URL(fileURLWithPath: dir).appendingPathComponent("motepost-\(name).png")
        try? app.screenshot().pngRepresentation.write(to: file)
    }
}
