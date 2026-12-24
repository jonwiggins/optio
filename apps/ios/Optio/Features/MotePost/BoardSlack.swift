import Foundation

struct BoardSlackChannel: Decodable, Identifiable {
    let id, name: String
    var is_private, is_im, is_mpim, is_archived, `private`: Bool?
    var locked: Bool { is_private == true || self.private == true }

    func visible(includePrivate: Bool) -> Bool {
        id.range(of: #"^[CG][A-Z0-9]+$"#, options: .regularExpression) != nil &&
        is_im != true && is_mpim != true && is_archived != true && (!locked || includePrivate)
    }
}

struct BoardSlackMessage: Decodable, Identifiable {
    let ts: String
    var user, bot_id, text: String?
    var replies, reply_count: Int?
    var id: String { ts }
    var author: String { user ?? bot_id ?? "Slack" }
    var replyCount: Int { replies ?? reply_count ?? 0 }

    // Quote every line and defang mentions in *all* fields, including metadata.
    func quote(in channel: BoardSlackChannel) -> String {
        let raw = "Slack · #\(channel.name) · \(author) · \(ts)\n\(text ?? "")"
        let clean = raw.replacingOccurrences(of: "@", with: "＠")
            .replacingOccurrences(of: "\u{60}", with: "｀")
            .replacingOccurrences(of: #"[\u202a-\u202e\u2066-\u2069]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\r\n|[\r\n\u0085\u2028\u2029]"#, with: "\n> ", options: .regularExpression)
        return "> " + clean
    }
}

struct BoardSlackPage: Decodable {
    struct Metadata: Decodable { var next_cursor: String? }
    var ok: Bool?
    var team, bot_id: String?
    var channels: [BoardSlackChannel]?
    var messages: [BoardSlackMessage]?
    var response_metadata: Metadata?
    var next: String?
    var cursor: String? {
        guard let value = next ?? response_metadata?.next_cursor, !value.isEmpty else { return nil }
        return value
    }
}

private final class NoSlackRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// A session has one immutable destination. With a LAN HTTP profile, only
/// Slack receives the token and there is no server-side agent grant.
struct BoardSlack {
    enum Failure: LocalizedError {
        case invalid, rate, unavailable, scopes
        var errorDescription: String? {
            switch self {
            case .invalid: "Check your Slack bot token and channel membership."
            case .rate: "Slack’s rate limit was reached. Try again in a minute."
            case .unavailable: "Couldn’t read Slack. Check your connection or reconnect."
            case .scopes: "Use a dedicated read-only bot with channels:read and channels:history. Only groups:read and groups:history are optional."
            }
        }
    }

    private static let network: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 25
        return URLSession(configuration: config, delegate: NoSlackRedirect(), delegateQueue: nil)
    }()

    struct Proxy {
        let base: URLRequest

        init?(_ api: APIClient) {
            guard let url = api.baseURL, Self.secure(url) else { return nil }
            var request = URLRequest(url: api.url("/api/work/motepost/slack"))
            api.applyHeaders(&request)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            base = request
        }

        static func secure(_ url: URL) -> Bool {
            url.scheme == "https" || (url.scheme == "http" &&
                ["localhost", "127.0.0.1", "[::1]"].contains(url.host() ?? ""))
        }

        func call<T: Decodable>(_ action: String, _ body: [String: Any]) async throws -> T {
            var request = base
            request.url = base.url?.appending(path: action)
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            return try await BoardSlack.fetch(request).0
        }
    }

    private enum Read: String {
        case auth = "auth.test", channels = "users.conversations"
        case history = "conversations.history", replies = "conversations.replies"
    }

    private static func fetch<T: Decodable>(_ request: URLRequest) async throws -> (T, HTTPURLResponse) {
        let (data, response) = try await network.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw Failure.unavailable }
        if http.statusCode == 429 { throw Failure.rate }
        guard http.statusCode == 200 else { throw Failure.unavailable }
        return (try JSONDecoder().decode(T.self, from: data), http)
    }

    static func privateAccess(_ header: String?) throws -> Bool {
        let scopes = Set((header ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) })
        let required: Set = ["channels:read", "channels:history"]
        let optional: Set = ["groups:read", "groups:history"]
        guard required.isSubset(of: scopes), scopes.isSubset(of: required.union(optional)) else {
            throw Failure.scopes
        }
        return optional.isSubset(of: scopes)
    }

    private static func direct(_ method: Read, _ token: String, _ fields: [String: String]) async throws -> (BoardSlackPage, Bool) {
        let url = URL(string: "https://slack.com/api/")!.appending(path: method.rawValue)
        var request = URLRequest(url: url.appending(queryItems: fields.map { URLQueryItem(name: $0.key, value: $0.value) }))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (page, response): (BoardSlackPage, HTTPURLResponse) = try await fetch(request)
        guard page.ok == true else { throw Failure.invalid }
        let scopes = response.value(forHTTPHeaderField: "x-oauth-scopes")
        let includePrivate = method == .auth || scopes != nil ? try privateAccess(scopes) : false
        return (page, includePrivate)
    }

    let workspace: String
    let expires: Date
    private let proxy: Proxy?
    private let credential: String
    private let includePrivate: Bool
    var canGrant: Bool { proxy != nil }

    static func connect(_ token: String, proxy: Proxy?) async throws -> Self {
        guard token.range(of: #"^xoxb-[A-Za-z0-9-]{10,500}\z"#, options: .regularExpression) != nil
        else { throw Failure.invalid }
        if let proxy {
            struct Connection: Decodable { let session, workspace: String; let expiresAt: Double }
            let data: Connection = try await proxy.call("connect", ["token": token])
            return Self(workspace: data.workspace, expires: Date(timeIntervalSince1970: data.expiresAt / 1000),
                        proxy: proxy, credential: data.session, includePrivate: true)
        }
        let (auth, includePrivate) = try await direct(.auth, token, [:])
        guard let team = auth.team, auth.bot_id != nil else { throw Failure.invalid }
        return Self(workspace: team, expires: Date().addingTimeInterval(8 * 3600),
                    proxy: nil, credential: token, includePrivate: includePrivate)
    }

    func page(channel: BoardSlackChannel? = nil, thread: String? = nil, cursor: String?) async throws -> BoardSlackPage {
        guard expires > Date() else { throw Failure.unavailable }
        var fields = [String: String]()
        fields["cursor"] = cursor
        fields["channel"] = channel?.id
        fields["ts"] = thread
        let action: Read = channel == nil ? .channels : (thread == nil ? .history : .replies)
        var page: BoardSlackPage
        if let proxy {
            fields["session"] = credential
            page = try await proxy.call(channel == nil
                                        ? "channels" : (thread == nil ? "history" : "replies"), fields)
        } else {
            fields["limit"] = channel == nil ? "100" : "15"
            if channel == nil {
                fields["types"] = includePrivate ? "public_channel,private_channel" : "public_channel"
                fields["exclude_archived"] = "true"
            }
            page = try await Self.direct(action, credential, fields).0
        }
        page.channels = page.channels?.filter { $0.visible(includePrivate: includePrivate) }
        return page
    }

    func grant(_ ids: Set<String>, channel: String, board: String) async throws {
        guard let proxy, expires > Date() else { throw Failure.unavailable }
        let _: BoardSlackPage = try await proxy.call("grants", [
            "session": credential, "channel": channel, "channelId": board, "agentIds": Array(ids),
        ])
    }

    func disconnect() async throws {
        if let proxy {
            let _: BoardSlackPage = try await proxy.call("disconnect", ["session": credential])
        }
    }
}
