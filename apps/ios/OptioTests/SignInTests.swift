import CryptoKit
import XCTest
@testable import Optio

final class SignInTests: XCTestCase {
    private let redirect = URL(string: "http://localhost:30310/api/auth/google/callback")!
    private let server = URL(string: "http://my-mac.local:30400")!

    // MARK: - What the server offers

    func testOlderServersOfferNoBrowserSignIn() throws {
        let json = #"{"providers":[{"name":"google","displayName":"Google"},{"name":"ldap","displayName":"Directory"}],"authDisabled":false}"#
        var options = try JSONDecoder().decode(SignInOptions.self, from: Data(json.utf8))
        XCTAssertEqual(options.usable.map(\.name), ["ldap"])
        options.appSignIn = true
        XCTAssertEqual(options.usable.map(\.name), ["google", "ldap"])
    }

    // MARK: - The one-time code

    func testCodeIsTakenOnlyForThisSignIn() throws {
        let secrets = SignInSecrets()
        XCTAssertEqual(try secrets.code(from: URL(string: "optio://auth/callback?code=abc&state=\(secrets.state)")!), "abc")
        for bad in ["code=abc&state=other", "code=abc", "state=\(secrets.state)", "code=&state=\(secrets.state)"] {
            XCTAssertThrowsError(try secrets.code(from: URL(string: "optio://auth/callback?\(bad)")!), bad)
        }
        XCTAssertThrowsError(try secrets.code(from: URL(string: "optio://auth/callback?error=email_not_allowed")!)) {
            XCTAssertEqual($0 as? SignInFlowError, .refused("email_not_allowed"))
        }
    }

    func testSecretsAreFreshAndTheChallengeMatchesTheServersCheck() {
        let a = SignInSecrets(), b = SignInSecrets()
        XCTAssertNotEqual(a.state, b.state)
        XCTAssertNotEqual(a.verifier, b.verifier)
        XCTAssertNotEqual(a.state, a.verifier)
        XCTAssertNotNil(a.challenge.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression))
    }

    // MARK: - Relay

    func testRelayIsOnlyForAPhoneAwayFromALocalhostServer() {
        XCTAssertTrue(CallbackRelay.isNeeded(redirect: redirect, server: server))
        XCTAssertFalse(CallbackRelay.isNeeded(redirect: redirect, server: URL(string: "http://127.0.0.1:30400")!))
        XCTAssertFalse(CallbackRelay.isNeeded(redirect: URL(string: "https://optio.example/api/auth/google/callback")!, server: server))
        XCTAssertFalse(CallbackRelay.isLoopback(URL(string: "http://localhost.evil.example")!))
    }

    func testRelayRefusesAddressesThePhoneCannotServe() {
        for address in ["https://localhost:8443/cb", "http://localhost/cb", "http://localhost:80/cb"] {
            XCTAssertThrowsError(try CallbackRelay(redirect: URL(string: address)!, server: server), address)
        }
    }

    func testRelayPassesOnOnlyTheCallback() {
        func forward(_ method: String, _ target: String) -> URLRequest? {
            CallbackRelay.forward(RelayRequest(method: method, target: target), redirect: redirect, server: server)
        }
        XCTAssertEqual(forward("GET", "/api/auth/google/callback?code=a%2Fb&state=s.t")?.url?.absoluteString,
                       "http://my-mac.local:30400/api/auth/google/callback?code=a%2Fb&state=s.t")
        for target in ["/", "/api/secrets", "/api/auth/github/callback?code=a", "/api/auth/google/callback/../../secrets",
                       "http://evil.example/api/auth/google/callback", "//evil.example/api/auth/google/callback"] {
            XCTAssertNil(forward("GET", target), target)
        }
        XCTAssertNil(forward("DELETE", "/api/auth/google/callback"))
    }

    func testRelayKeepsTheReasonWhenTheServerSendsItsLoginPage() {
        XCTAssertEqual(CallbackRelay.destination("optio://auth/callback?code=a&state=s"), "optio://auth/callback?code=a&state=s")
        XCTAssertEqual(CallbackRelay.destination("http://localhost:30310/login?error=invalid_state"), "optio://auth/callback?error=invalid_state")
        XCTAssertEqual(CallbackRelay.destination("optio://settings"), "optio://auth/callback?error=auth_failed")
        XCTAssertEqual(CallbackRelay.destination(nil), "optio://auth/callback?error=auth_failed")
    }

    /// Coming back from another app starts the relay again; closing the sheet ends it.
    func testRelayAnswersAfterARestartAndNotAfterStop() async throws {
        let address = URL(string: "http://localhost:38471/api/auth/oidc/callback")!
        let relay = try CallbackRelay(redirect: address, server: server)
        defer { relay.stop() }
        func answers() async -> Int? {
            var request = URLRequest(url: URL(string: "http://127.0.0.1:38471/elsewhere")!)
            request.timeoutInterval = 5
            let session = URLSession(configuration: .ephemeral)
            return (try? await session.data(for: request).1 as? HTTPURLResponse)?.statusCode
        }
        try await relay.start()
        var status = await answers()
        XCTAssertEqual(status, 404)
        try await relay.start()
        status = await answers()
        XCTAssertEqual(status, 404)
        relay.stop()
        try await relay.start()
        status = await answers()
        XCTAssertNil(status)
    }

    func testOverlappingRestartsAllFinishAndLeaveOneListener() async throws {
        let relay = try CallbackRelay(redirect: URL(string: "http://localhost:38472/api/auth/oidc/callback")!, server: server)
        defer { relay.stop() }
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<10 { group.addTask { try await relay.start() } }
            try await group.waitForAll()
        }
        let (_, response) = try await URLSession(configuration: .ephemeral).data(from: URL(string: "http://127.0.0.1:38472/x")!)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 404)
    }

    /// Cancelling the sheet as the callback arrives must not crash the app.
    func testStoppingWhileTheCallbackArrives() async throws {
        let dead = URL(string: "http://127.0.0.1:9")!
        // A port of its own each round: closing one takes the system a moment.
        for port in 38_500..<38_650 {
            let relay = try CallbackRelay(redirect: URL(string: "http://localhost:\(port)/api/auth/oidc/callback")!, server: dead)
            try await relay.start()
            let session = URLSession(configuration: .ephemeral)
            let call = Task { try? await session.data(from: URL(string: "http://127.0.0.1:\(port)/api/auth/oidc/callback?code=c&state=s")!) }
            try await Task.sleep(for: .microseconds(Int.random(in: 0...3000)))
            relay.stop()
            session.invalidateAndCancel()
            _ = await call.value
        }
    }

    func testRequestParsing() {
        let post = "POST /cb HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 5\r\n\r\n"
        XCTAssertEqual(RelayRequest.parse(Data("GET /cb HTTP/1.1\r\nHost".utf8)), .partial)
        XCTAssertEqual(RelayRequest.parse(Data((post + "a=1").utf8)), .partial)
        XCTAssertEqual(RelayRequest.parse(Data((post + "a=1&b").utf8)), .complete(RelayRequest(
            method: "POST", target: "/cb", contentType: "application/x-www-form-urlencoded", body: Data("a=1&b".utf8))))
        for bad in ["nonsense\r\n\r\n", "GET /cb HTTP/1.1\r\nContent-Length: -1\r\n\r\n",
                    "GET /cb HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n"] {
            XCTAssertEqual(RelayRequest.parse(Data(bad.utf8)), .invalid, bad)
        }
    }
}
