import XCTest

/// Signs in through the system browser sheet, from an address to the signed-in shell.
/// Needs a server with one browser provider that approves by itself (the stand-in in
/// `apps/api/src/test-utils/e2e/oidc-provider.ts`): OPTIO_UITEST_SIGNIN_URL (not a
/// localhost address, so the callback relay runs) and OPTIO_UITEST_SIGNIN_PROVIDER
/// (its display name); screenshots in OPTIO_UITEST_SHOT_DIR.
final class SignInUITests: XCTestCase {
    func testBrowserSignIn() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["OPTIO_UITEST_SIGNIN_URL"], let provider = env["OPTIO_UITEST_SIGNIN_PROVIDER"] else {
            throw XCTSkip("set OPTIO_UITEST_SIGNIN_URL / _PROVIDER")
        }
        let app = XCUIApplication()
        app.launch()
        let address = app.textFields["laptop.tailnet.ts.net"]
        XCTAssertTrue(address.waitForExistence(timeout: 20), "needs a signed-out app")
        address.tap()
        address.typeText(server)
        save(app.screenshot(), "signin-address")
        address.typeText("\n")

        let button = app.buttons["Continue with \(provider)"]
        XCTAssertTrue(button.waitForExistence(timeout: 20), "provider not offered")
        XCTAssertTrue(app.buttons["Use an API key instead"].exists)
        save(app.screenshot(), "signin-providers")
        button.tap()

        // "Optio" Wants to Use "localhost" to Sign In
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Continue"]
        XCTAssertTrue(allow.waitForExistence(timeout: 15), "no browser sheet")
        allow.tap()

        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: button)
        let result = XCTWaiter.wait(for: [gone], timeout: 40)
        save(app.screenshot(), "signin-done")
        XCTAssertEqual(result, .completed, "still on the sign-in screen")
        XCTAssertTrue(app.tabBars.firstMatch.waitForExistence(timeout: 20) || app.buttons["Work"].exists)
    }

    private func save(_ shot: XCUIScreenshot, _ name: String) {
        if let dir = ProcessInfo.processInfo.environment["OPTIO_UITEST_SHOT_DIR"] {
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
