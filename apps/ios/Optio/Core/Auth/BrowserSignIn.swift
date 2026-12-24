import AuthenticationServices
import CryptoKit
import Foundation
import UIKit

/// A way to sign in the server offers (`GET /api/auth/providers`).
struct SignInProvider: Decodable, Hashable, Identifiable {
    var name: String
    var displayName: String
    var id: String { name }
    /// A username and password form instead of a browser.
    var usesPassword: Bool { name == "ldap" }
}

/// What a server says about signing in, before anyone has.
struct SignInOptions: Decodable, Equatable {
    var providers: [SignInProvider] = []
    var authDisabled = false
    /// Absent from servers that only take the CLI's loopback callback.
    var appSignIn: Bool?

    /// The providers this app can use there.
    var usable: [SignInProvider] {
        providers.filter { $0.usesPassword || appSignIn == true }
    }
}

struct IssuedKey: Decodable { var token: String }

extension APIClient {
    func signInOptions() async throws -> SignInOptions {
        let (data, response) = try await exchange("GET", "/api/auth/providers", query: [:], body: Optional<Empty>.none)
        // The web app's proxy takes a browser's cookie and drops this app's key.
        if response.value(forHTTPHeaderField: "x-optio-web-proxy") != nil { throw SignInFlowError.webAddress }
        guard let options = try? decoder.decode(SignInOptions.self, from: data) else {
            throw APIError(status: 0, message: "Not an Optio server", body: data)
        }
        return options
    }

    func passwordSignIn(username: String, password: String, device: String) async throws -> String {
        struct Body: Encodable { var username, password, client_name: String; var cli = true }
        return try await post("/api/auth/ldap/login",
                              body: Body(username: username, password: password, client_name: device),
                              as: IssuedKey.self).token
    }
}

enum SignInFlowError: LocalizedError, Equatable {
    case cancelled
    /// The code the server ended the sign-in with (`apps/web/src/app/login/page.tsx`).
    case refused(String)
    /// The provider returns to an address this phone can't stand in for.
    case unreachableReturn(String)
    case portBusy(Int)
    /// The address is the web app's, which can't take the app's key.
    case webAddress

    var errorDescription: String? {
        switch self {
        case .cancelled: return nil
        case .refused(let code): return Self.message(for: code)
        case .unreachableReturn(let origin):
            return "This server's sign-in returns to \(origin), which this phone can't open. Use an API key, or give the server an address the phone can reach."
        case .webAddress:
            return "That's the address of the Optio web app. Enter the API's address instead: usually the same name with port 30400."
        case .portBusy(let port):
            return "Another app is using port \(port), which this sign-in needs. Close it and try again, or use an API key."
        }
    }

    static func message(for code: String) -> String {
        switch code {
        case "domain_not_allowed": return "That account isn't from an organization allowed to sign in here."
        case "email_not_allowed": return "That account isn't allowed to sign in here."
        case "unverified_email": return "The provider hasn't verified that account's email address."
        case "group_not_allowed": return "Your account isn't in a group allowed to use Optio."
        case "account_disabled": return "Your Optio account is disabled. Ask an Optio administrator if you should still have access."
        case "invalid_state", "missing_params": return "The sign-in expired. Try again."
        case "provider_error": return "The sign-in provider refused the request, or it was cancelled there."
        default: return "Sign-in failed. Try again; if it keeps failing, test the sign-in settings in the web app."
        }
    }
}

/// The two secrets of one sign-in: the state that ties the answer to it and the
/// PKCE verifier without which the returned code is useless.
struct SignInSecrets {
    let state = Self.random()
    let verifier = Self.random()

    var challenge: String { Data(SHA256.hash(data: Data(verifier.utf8))).base64URL }

    private static func random() -> String {
        var generator = SystemRandomNumberGenerator()
        return Data((0..<32).map { _ in UInt8.random(in: .min ... .max, using: &generator) }).base64URL
    }

    /// The one-time code in the callback, or why there is none.
    func code(from callback: URL) throws -> String {
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        if let error = value("error") { throw SignInFlowError.refused(error) }
        guard value("state") == state, let code = value("code"), !code.isEmpty else {
            throw SignInFlowError.refused("invalid_state")
        }
        return code
    }
}

/// Signs in through the system's browser sheet and returns a personal key, using
/// the PKCE flow `optio login` uses.
@MainActor
final class BrowserSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let callback = BrowserSignInCallback.address
    private var session: ASWebAuthenticationSession?

    func signIn(to server: URL, provider: SignInProvider, device: String) async throws -> String {
        struct Start: Encodable {
            var provider, callback, state, code_challenge, client_name: String
            var code_challenge_method = "S256"
        }
        struct Started: Decodable { var url: URL; var redirectUri: URL? }
        struct Exchange: Encodable { var code, code_verifier: String }

        let api = APIClient()
        api.configure(baseURL: server, token: nil, workspaceId: nil)
        let secrets = SignInSecrets()
        let started = try await api.post("/api/auth/cli/start", body: Start(
            provider: provider.name, callback: Self.callback, state: secrets.state,
            code_challenge: secrets.challenge, client_name: device), as: Started.self)

        var relay: CallbackRelay?
        defer { relay?.stop() }
        if let redirect = started.redirectUri, CallbackRelay.isNeeded(redirect: redirect, server: server) {
            relay = try CallbackRelay(redirect: redirect, server: server)
            try await relay?.start()
        }
        // iOS can take the socket back while the app is suspended, for instance
        // while the person is in their authenticator app.
        let returning = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
        ) { [relay] _ in
            Task { try? await relay?.start() }
        }
        defer { NotificationCenter.default.removeObserver(returning) }

        let returned = try await browse(to: started.url)
        let code = try secrets.code(from: returned)
        return try await api.post("/api/auth/cli/token",
                                  body: Exchange(code: code, code_verifier: secrets.verifier),
                                  as: IssuedKey.self).token
    }

    private func browse(to url: URL) async throws -> URL {
        defer { session = nil }
        return try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "optio") { url, error in
                if let url {
                    continuation.resume(returning: url)
                } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    continuation.resume(throwing: SignInFlowError.cancelled)
                } else {
                    continuation.resume(throwing: error ?? SignInFlowError.cancelled)
                }
            }
            session.presentationContextProvider = self
            self.session = session
            // A failed start also calls the completion handler, which resumes.
            session.start()
        }
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
            return scene?.keyWindow ?? ASPresentationAnchor()
        }
    }
}

private extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
