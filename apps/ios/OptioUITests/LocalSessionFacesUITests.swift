import XCTest

/// Walks a Local session's two faces on a real terminal and saves screenshots:
/// Transcript (default), the Screen (fitted to the phone, or sized for another
/// device when a screen showing it is in use), the claim, and the composer.
/// Needs a dev server and a *throwaway* terminal id — opening the Screen and the
/// claim resize its PTY, and the composer types into it:
///   OPTIO_UITEST_SERVER_URL, OPTIO_UITEST_TOKEN, OPTIO_UITEST_TERMINAL_ID
///   (optional OPTIO_UITEST_TERMINAL_TITLE to navigate by row when the deep link
///   misses, OPTIO_UITEST_SHOT_DIR for PNGs, OPTIO_UITEST_MESSAGE to send)
final class LocalSessionFacesUITests: XCTestCase {
    func testOpenRecordedSubagent() throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["OPTIO_UITEST_SERVER_URL"], let token = env["OPTIO_UITEST_TOKEN"],
              let title = env["OPTIO_UITEST_TERMINAL_TITLE"], let child = env["OPTIO_UITEST_SUBAGENT_NAME"] else {
            throw XCTSkip("requires a recorded Local subagent")
        }
        let app = XCUIApplication()
        app.launchEnvironment["OPTIO_DEV_SERVER_URL"] = url
        app.launchEnvironment["OPTIO_DEV_TOKEN"] = token
        app.launch()
        let work = app.tabBars.buttons["Work"]
        XCTAssertTrue(work.waitForExistence(timeout: 10))
        work.tap()
        let history = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "History")).firstMatch
        XCTAssertTrue(history.waitForExistence(timeout: 10))
        history.tap()
        let session = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        session.tap()
        let menu = app.buttons["session-menu"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        app.buttons["Subagents"].firstMatch.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", child)).firstMatch.waitForExistence(timeout: 15))
        app.buttons["Usage details"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Estimated cost'")).firstMatch.exists)
        app.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
    }

    func testTranscriptAndScreenFaces() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["OPTIO_UITEST_SERVER_URL"], let token = env["OPTIO_UITEST_TOKEN"], let terminal = env["OPTIO_UITEST_TERMINAL_ID"] else {
            throw XCTSkip("set OPTIO_UITEST_SERVER_URL / _TOKEN / _TERMINAL_ID")
        }
        let app = XCUIApplication()
        app.launchEnvironment["OPTIO_DEV_SERVER_URL"] = server
        app.launchEnvironment["OPTIO_DEV_TOKEN"] = token
        app.launchEnvironment["OPTIO_DEV_OPEN_URL"] = "optio://local/\(terminal)"
        app.launch()
        sleep(8)
        // One bar button flips between the two faces.
        let toggle = app.buttons["session-view-toggle"].firstMatch
        // The dev deep link is best-effort (it can fire before the shell is up);
        // a second launch usually lands. Failing that, walk there by row title.
        if !toggle.waitForExistence(timeout: 4) {
            app.terminate()
            app.launch()
            sleep(8)
        }
        if !toggle.waitForExistence(timeout: 4), let title = env["OPTIO_UITEST_TERMINAL_TITLE"] {
            var row = app.staticTexts[title].firstMatch
            if !row.exists {
                app.tabBars.buttons["Work"].tap()
                row = app.staticTexts[title].firstMatch
            }
            XCTAssertTrue(row.waitForExistence(timeout: 8), "terminal row \(title) not found")
            row.tap()
            XCTAssertTrue(toggle.waitForExistence(timeout: 10), "view toggle not found after navigating")
            sleep(3)
        }
        XCTAssertTrue(toggle.exists, "view toggle not found")
        save(app.screenshot(), "1-transcript")

        toggle.tap()
        sleep(4)
        save(app.screenshot(), "2-screen-passive")

        if let message = env["OPTIO_UITEST_MESSAGE"] {
            toggle.tap()
            sleep(1)
            let field = app.textFields["Message the agent"].firstMatch
            XCTAssertTrue(field.waitForExistence(timeout: 5), "composer not found")
            field.tap()
            field.typeText(message)
            app.buttons["Send"].firstMatch.tap()
            sleep(6)
            save(app.screenshot(), "3-after-send")
            toggle.tap()
            sleep(3)
        }

        let claim = app.buttons["Use this screen"].firstMatch
        if claim.waitForExistence(timeout: 3) {
            claim.tap()
            sleep(3)
            save(app.screenshot(), "4-screen-claimed")
        }
    }

    private func save(_ shot: XCUIScreenshot, _ name: String) {
        let a = XCTAttachment(screenshot: shot)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
        if let dir = ProcessInfo.processInfo.environment["OPTIO_UITEST_SHOT_DIR"] {
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
