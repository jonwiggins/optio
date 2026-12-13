import XCTest

/// Run against the isolated mobile dev API. Exercises the redesigned navigation,
/// work filters and optional examples without creating or modifying work.
final class MobileDesignUITests: XCTestCase {
    func testWorkSearchIsVisibleAndFiltersRows() throws {
        let app = try launch(section: "work")
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 15))
        XCTAssertTrue(search.isHittable, "Search must be visible without pulling down the list")
        search.tap()
        search.typeText("no-work-matches-this-query")
        XCTAssertTrue(app.staticTexts["No matching work"].waitForExistence(timeout: 5))
        app.buttons["Clear filters"].tap()
        XCTAssertTrue(app.staticTexts["No matching work"].waitForNonExistence(timeout: 5))
        save(app, "ios-work-search")
    }

    func testOverviewHasOneActiveWorkList() throws {
        let app = try launch(section: "overview")
        XCTAssertTrue(app.staticTexts["Active now"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.staticTexts["Needs you"].exists, "The duplicate attention list is removed")
        save(app, "ios-overview-work")
    }

    func testCostSummaryIsNotDisabledAndCardsScrollVertically() throws {
        let app = try launch(section: "costs")
        let totalLabel = NSPredicate(format: "label BEGINSWITH %@", "Total:")
        let total = app.descendants(matching: .any).matching(totalLabel).firstMatch
        XCTAssertTrue(total.waitForExistence(timeout: 15))
        XCTAssertTrue(total.isEnabled)
        XCTAssertFalse(app.buttons.matching(totalLabel).firstMatch.exists, "Read-only metrics must not be disabled buttons")
        save(app, "ios-costs-summary")

        let marker = app.staticTexts["Cost by model"]
        XCTAssertTrue(marker.waitForExistence(timeout: 5))
        let before = marker.frame
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.76))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.4)))
        XCTAssertTrue(marker.waitForExistence(timeout: 5))
        XCTAssertLessThan(marker.frame.minY, before.minY - 40, "A diagonal drag should scroll down the cards")
        XCTAssertEqual(marker.frame.minX, before.minX, accuracy: 1, "Cards must stay aligned horizontally")
        save(app, "ios-costs-scrolled")
    }

    func testWorkFiltersAndCreation() throws {
        let app = try launch(section: "work")
        let needsYou = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Needs you:")).firstMatch
        XCTAssertTrue(needsYou.waitForExistence(timeout: 15))
        save(app, "ios-work")
        needsYou.tap()
        XCTAssertTrue(needsYou.isSelected)
        needsYou.tap()
        XCTAssertFalse(needsYou.isSelected)
        app.buttons["New work"].firstMatch.tap()
        let standard = app.segmentedControls.buttons["Standard"]
        XCTAssertTrue(standard.waitForExistence(timeout: 5))
        if !standard.isSelected { standard.tap() }
        let examples = app.buttons["Use an example"].firstMatch
        XCTAssertTrue(examples.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Open a PR"].exists)
        save(app, "ios-new-work")
        examples.tap()
        XCTAssertTrue(app.buttons["Open a PR"].waitForExistence(timeout: 3))
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(needsYou.waitForExistence(timeout: 5))
    }

    func testCompactWorkRoundTrip() throws {
        let app = try launch(section: "work")
        let newWork = app.buttons["New work"].firstMatch
        XCTAssertTrue(newWork.waitForExistence(timeout: 15))
        newWork.tap()
        let compact = app.segmentedControls.buttons["Compact"]
        let standard = app.segmentedControls.buttons["Standard"]
        XCTAssertTrue(compact.waitForExistence(timeout: 5))
        compact.tap()
        XCTAssertTrue(app.buttons["Name & more"].waitForExistence(timeout: 5))
        if app.frame.height >= 812 {
            XCTAssertTrue(app.buttons["Name & more"].isHittable, "The ordinary portrait overview fits on a phone")
        }

        // A layout change by itself neither dirties nor creates a draft.
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(newWork.waitForExistence(timeout: 5))
        newWork.tap()
        XCTAssertTrue(compact.waitForExistence(timeout: 5))
        XCTAssertTrue(compact.isSelected)
        app.buttons["Use an example"].firstMatch.tap()
        app.buttons["Scheduled run"].tap()
        app.buttons["Access"].tap()
        app.buttons["Owner"].tap()
        app.buttons["Private"].tap()
        app.navigationBars.buttons.firstMatch.tap()
        let editor = app.textViews.firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText("Summarize release blockers.")
        let who = app.buttons["Who"].value as? String
        XCTAssertNotNil(who)
        standard.tap()
        XCTAssertTrue(standard.isSelected)
        XCTAssertTrue(app.buttons["Daily 09:00 UTC"].firstMatch.waitForExistence(timeout: 5))
        compact.tap()
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        XCTAssertEqual(editor.value as? String, "Summarize release blockers.")
        XCTAssertEqual(app.buttons["When"].value as? String, "Daily 09:00 UTC")
        XCTAssertEqual(app.buttons["Access"].value as? String, "Private")
        XCTAssertEqual(app.buttons["Who"].value as? String, who)
        save(app, "ios-new-work-compact")
        standard.tap()
        app.buttons["Cancel"].firstMatch.tap()
        app.buttons["Discard"].tap()
    }

    /// scripts/agent-ui-fixture.mjs holds the repo list until Where is open.
    @MainActor
    func testRepoLoadSurvivesLayoutSwitchAndCompactNavigation() async throws {
        guard let server = ProcessInfo.processInfo.environment["OPTIO_UITEST_AGENT_SERVER_URL"],
              let url = URL(string: server), url.host == "127.0.0.1" else {
            throw XCTSkip("Start the isolated agent-ui-fixture and set OPTIO_UITEST_AGENT_SERVER_URL")
        }
        let (data, _) = try await URLSession.shared.data(from: url.appending(path: "/fixture"))
        let marker = try JSONDecoder().decode([String: String].self, from: data)
        guard marker["fixture"] == "optio-agent-ui" else { return XCTFail("Expected the isolated fixture") }
        let app = XCUIApplication()
        app.launchArguments = ["--optio-ui-test-server=\(server)"]
        app.launchEnvironment["OPTIO_DEV_SECTION"] = "work"
        app.launchEnvironment["OPTIO_DEV_NO_PUSH_PROMPT"] = "1"
        app.launch()
        let newWork = app.buttons["New work"].firstMatch
        XCTAssertTrue(newWork.waitForExistence(timeout: 15))
        _ = try await URLSession.shared.data(from: url.appending(path: "/fixture/repos/hold"))
        newWork.tap()
        let standard = app.segmentedControls.buttons["Standard"]
        XCTAssertTrue(standard.waitForExistence(timeout: 5))
        if !standard.isSelected { standard.tap() }
        app.segmentedControls.buttons["Compact"].tap()
        app.buttons["Where"].tap()
        let field = app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("-release")
        let branch = try XCTUnwrap(field.value as? String)
        XCTAssertTrue(branch.contains("release"))
        let release = url.appending(path: "/fixture/repos/release")
        let (count, _) = try await URLSession.shared.data(from: release)
        XCTAssertEqual(try JSONDecoder().decode(Int.self, from: count), 1)
        let loaded = app.buttons.matching(NSPredicate(format: "value == %@", "demo/catalog")).firstMatch
        XCTAssertTrue(loaded.waitForExistence(timeout: 5), "The original request should complete inside Where")
        XCTAssertEqual(field.value as? String, branch, "A late default branch must not replace an edit")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertEqual(app.buttons["Where"].value as? String, "demo/catalog · \(branch)")
        standard.tap()
    }

    func testHubDestinationsRemainReachable() throws {
        let app = try launch(section: "work")
        XCTAssertTrue(app.buttons["New work"].firstMatch.waitForExistence(timeout: 15))
        for (tab, section) in [("Library", "Repos"), ("Work", "Reviews"), ("Work", "Inbox")] {
            app.tabBars.buttons[tab].tap()
            let button = app.buttons[section].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            button.tap()
            XCTAssertTrue(button.isSelected)
            save(app, "ios-\(section.lowercased())")
        }
        app.tabBars.buttons["More"].tap()
        app.buttons["Costs"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Costs"].waitForExistence(timeout: 5))
        save(app, "ios-costs-in-more")
        app.navigationBars.buttons["More"].tap()
        app.tabBars.buttons["Overview"].tap()
        XCTAssertTrue(app.navigationBars["Overview"].waitForExistence(timeout: 5))
        save(app, "ios-overview")
        app.tabBars.buttons["More"].tap()
        let servers = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Servers")).firstMatch
        for _ in 0..<4 where !servers.isHittable { app.swipeUp() }
        XCTAssertTrue(servers.isHittable)
        save(app, "ios-more")
        servers.tap()
        XCTAssertTrue(app.navigationBars["Servers"].waitForExistence(timeout: 5))
    }

    private func launch(section: String) throws -> XCUIApplication {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["OPTIO_UITEST_SERVER_URL"], let token = env["OPTIO_UITEST_TOKEN"] else {
            throw XCTSkip("Requires the isolated mobile dev API: OPTIO_UITEST_SERVER_URL / OPTIO_UITEST_TOKEN")
        }
        let app = XCUIApplication()
        app.launchEnvironment["OPTIO_DEV_SERVER_URL"] = server
        app.launchEnvironment["OPTIO_DEV_TOKEN"] = token
        app.launchEnvironment["OPTIO_DEV_NO_PUSH_PROMPT"] = "1"
        app.launchEnvironment["OPTIO_DEV_SECTION"] = section
        app.launch()
        return app
    }

    private func save(_ app: XCUIApplication, _ name: String) {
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
