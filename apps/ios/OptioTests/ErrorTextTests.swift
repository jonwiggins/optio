import XCTest
@testable import Optio

/// Every error the app shows is worded here. The rule under test: a person
/// reads what happened and what to do, never a raw system string.
final class ErrorTextTests: XCTestCase {
    private func api(_ status: Int, _ message: String = "", url: URLError.Code? = nil) -> APIError {
        APIError(status: status, message: message, body: nil, urlCode: url)
    }

    func testACancelledRequestIsNotAnError() {
        // What a screen going away mid-request used to show: a red "cancelled".
        let cancellations: [Error] = [CancellationError(), URLError(.cancelled), api(0, "cancelled", url: .cancelled),
                                      NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)]
        for error in cancellations {
            XCTAssertTrue(ErrorText.isCancellation(error))
            XCTAssertNil(ErrorText.present(error, what: "sessions"))
            XCTAssertNil(ErrorText.message(error))
            XCTAssertNil(error.userMessage)
            XCTAssertNil(ErrorText.message(error, doing: "Couldn't save"))
        }
        XCTAssertFalse(ErrorText.isCancellation(URLError(.timedOut)))
        XCTAssertFalse(ErrorText.isCancellation(api(500)))
    }

    func testNetworkFailuresSayWhatToCheck() {
        XCTAssertEqual(ErrorText.message(URLError(.notConnectedToInternet)), "You're offline. Check Wi‑Fi or cellular, then try again.")
        XCTAssertEqual(ErrorText.present(api(0, "The Internet connection appears to be offline.", url: .notConnectedToInternet))?.symbol, "wifi.slash")
        XCTAssertEqual(ErrorText.present(URLError(.timedOut))?.title, "The server took too long to answer")
        XCTAssertEqual(ErrorText.present(URLError(.cannotFindHost))?.title, "Can't find the server")
        XCTAssertEqual(ErrorText.present(URLError(.cannotConnectToHost))?.title, "Can't reach the server")
        XCTAssertEqual(ErrorText.present(URLError(.serverCertificateUntrusted))?.title, "Couldn't make a secure connection")
        // An unanswered request with no code is still "can't reach", never the raw text.
        XCTAssertEqual(ErrorText.present(api(0, "The operation couldn’t be completed. (kCFErrorDomainCFNetwork error 310.)"))?.title, "Can't reach the server")
        for code in [URLError.Code.notConnectedToInternet, .timedOut, .cannotConnectToHost, .networkConnectionLost] {
            XCTAssertEqual(ErrorText.present(URLError(code))?.retryable, true)
        }
    }

    func testLoadFailuresNameWhatWasLoading() {
        let shown = ErrorText.present(URLError(.notConnectedToInternet), what: "the overview")
        XCTAssertEqual(shown?.title, "Couldn't load the overview")
        XCTAssertEqual(shown?.detail, "You're offline. Check Wi‑Fi or cellular, then try again.")
        XCTAssertEqual(ErrorText.present(api(500), what: "session")?.title, "Couldn't load this session")
        XCTAssertEqual(ErrorText.present(api(500), what: "sessions")?.title, "Couldn't load sessions")
        XCTAssertEqual(ErrorText.present(api(500), what: "work")?.title, "Couldn't load work")
        XCTAssertEqual(ErrorText.present(api(500), what: "MCP server")?.title, "Couldn't load this MCP server")
        XCTAssertEqual(ErrorText.present(api(500), what: "The activity feed")?.title, "Couldn't load the activity feed")
        XCTAssertEqual(ErrorText.present(api(500), what: "Pod detail")?.title, "Couldn't load this pod")
        XCTAssertEqual(ErrorText.present(api(500), what: "Analytics")?.title, "Couldn't load analytics")
    }

    func testSomethingDeletedSaysSoOnce() {
        let gone = ErrorText.present(api(404, "Not Found"), what: "sessions")
        XCTAssertEqual(gone?.title, "That session no longer exists")
        XCTAssertEqual(gone?.detail, "It may have been deleted.")
        XCTAssertEqual(gone?.retryable, false)
        XCTAssertEqual(ErrorText.present(api(404), what: "the log")?.title, "That log no longer exists")
        XCTAssertEqual(ErrorText.present(api(404, "No such trigger"))?.detail, "No such trigger")
    }

    func testTheServersOwnSentenceIsKeptAndItsStatusNameIsNot() {
        XCTAssertEqual(ErrorText.message(api(400, "name is required")), "name is required")
        XCTAssertEqual(ErrorText.message(api(409, "A secret named API_KEY already exists")), "A secret named API_KEY already exists")
        XCTAssertEqual(ErrorText.message(api(403, "Admins only")), "You don't have permission for this. Admins only")
        XCTAssertEqual(ErrorText.message(api(403, "Forbidden")), "You don't have permission for this")
        XCTAssertEqual(ErrorText.message(api(500, "Internal Server Error")), "The server hit an error")
        XCTAssertEqual(ErrorText.message(api(500, "relation \"tasks\" does not exist")), "The server hit an error. relation \"tasks\" does not exist")
        XCTAssertEqual(ErrorText.message(api(422)), "The server didn't accept that. HTTP 422.")
        XCTAssertEqual(ErrorText.present(api(401))?.title, "You're signed out")
        XCTAssertEqual(ErrorText.present(api(429))?.title, "Too many requests")
        XCTAssertEqual(ErrorText.present(api(503))?.title, "The server is unavailable")
        XCTAssertEqual(ErrorText.present(api(403))?.retryable, false)
        XCTAssertEqual(ErrorText.present(api(503))?.retryable, true)
    }

    func testAnActionThatFailedSaysWhichAndWhy() {
        XCTAssertEqual(ErrorText.message(api(409, "That name is taken"), doing: "Couldn't create it"), "Couldn't create it. That name is taken")
        XCTAssertEqual(ErrorText.message(URLError(.timedOut), doing: "Couldn't save the secret"),
                       "Couldn't save the secret. The server took too long to answer. It may be busy, or not reachable from this network.")
    }

    func testNothingRawReachesTheScreen() {
        struct Odd: Error {}
        let errors: [Error] = [Odd(), api(0, "Decoding WorkRow failed: keyNotFound(…)"), api(0, "cancelled"), api(502, "<html>Bad Gateway</html>"),
                               DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "x")), NSError(domain: "kCFErrorDomainCFNetwork", code: 310)]
        for error in errors {
            let text = ErrorText.humanize(error, what: "sessions")
            for raw in ["HTTP 0", "cancelled", "keyNotFound", "Odd", "error 310", "couldn’t be completed", "<html>"] {
                XCTAssertFalse(text.contains(raw), "\(raw) in \(text)")
            }
        }
        XCTAssertEqual(ErrorText.present(api(0, "Decoding WorkRow failed"))?.retryable, false)
        XCTAssertEqual(api(0, "Decoding X failed").localizedDescription, ErrorText.humanize(api(0, "Decoding X failed")))
    }
}
