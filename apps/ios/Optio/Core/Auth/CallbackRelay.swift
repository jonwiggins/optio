import Foundation
import Network

/// Stands in for the server at `localhost` while a sign-in is open.
///
/// Google and others return only to HTTPS or `localhost`, so a server on someone's
/// own machine registers `http://localhost:<port>/api/auth/<provider>/callback`. On
/// the phone that address is the phone. For the length of one sign-in this listens
/// there, on the loopback interface only, hands that one path to the real server,
/// and passes its redirect back to the browser sheet.
final class CallbackRelay: @unchecked Sendable {
    private let redirect: URL
    private let server: URL
    private let port: NWEndpoint.Port
    private let queue = DispatchQueue(label: "dev.optio.sign-in-relay")
    private let lock = NSLock()
    private var listener: NWListener?
    private var stopped = false
    private var starting: Task<Void, Error>?

    static func isNeeded(redirect: URL, server: URL) -> Bool {
        isLoopback(redirect) && !isLoopback(server)
    }

    static func isLoopback(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")) else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1"
    }

    init(redirect: URL, server: URL) throws {
        // iOS apps can't listen below 1024, and can't answer TLS for localhost.
        guard redirect.scheme == "http", let number = redirect.port, number >= 1024,
              let port = NWEndpoint.Port(rawValue: UInt16(clamping: number)) else {
            throw SignInFlowError.unreachableReturn("\(redirect.scheme ?? "http")://\(redirect.host ?? "localhost")")
        }
        self.redirect = redirect
        self.server = server
        self.port = port
    }

    /// Starts listening, or starts over: a second call replaces the listener. Calls
    /// take turns, so none cancels a listener that hasn't started.
    func start() async throws {
        let turn = lock.withLock {
            let previous = starting
            let next = Task {
                _ = await previous?.result
                try await listen()
            }
            starting = next
            return next
        }
        try await turn.value
    }

    private func listen() async throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        parameters.allowLocalEndpointReuse = true
        let listener = try NWListener(using: parameters, on: port)
        guard await replace(with: listener) else { return }
        listener.newConnectionHandler = { [weak self] in self?.serve($0) }
        let busy = SignInFlowError.portBusy(Int(port.rawValue))
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            var waiting: CheckedContinuation<Void, Error>? = continuation
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready: waiting?.resume(); waiting = nil
                case .failed, .waiting, .cancelled: waiting?.resume(throwing: busy); waiting = nil
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    /// Closes the current listener and waits for its port. False once stopped.
    private func replace(with next: NWListener) async -> Bool {
        let old: NWListener? = lock.withLock {
            defer { if !stopped { listener = next } }
            return stopped ? nil : listener
        }
        if let old {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                queue.async {
                    // A listener iOS already ended never reports again.
                    if case .cancelled = old.state { return continuation.resume() }
                    var waiting: CheckedContinuation<Void, Never>? = continuation
                    old.stateUpdateHandler = { state in
                        if case .cancelled = state { waiting?.resume(); waiting = nil }
                    }
                    old.cancel()
                }
            }
        }
        return lock.withLock { !stopped }
    }

    func stop() {
        lock.withLock {
            stopped = true
            listener?.cancel()
            listener = nil
        }
    }

    // MARK: - One request

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        read(connection, Data())
    }

    private func read(_ connection: NWConnection, _ buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, done, error in
            guard let self else { return connection.cancel() }
            let buffer = buffer + (data ?? Data())
            switch RelayRequest.parse(buffer) {
            case .complete(let request): Task { await self.answer(connection, request) }
            case .partial where !done && error == nil: self.read(connection, buffer)
            default: self.reply(connection, status: "400 Bad Request")
            }
        }
    }

    private func answer(_ connection: NWConnection, _ request: RelayRequest) async {
        guard let forwarded = Self.forward(request, redirect: redirect, server: server) else {
            return reply(connection, status: "404 Not Found")
        }
        guard !lock.withLock({ stopped }) else { return connection.cancel() }
        // One session per request: a shared one, invalidated by stop(), raises an
        // exception when a callback arrives at that moment.
        let session = URLSession(configuration: .ephemeral, delegate: KeepRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        guard let (_, response) = try? await session.data(for: forwarded), let http = response as? HTTPURLResponse else {
            return reply(connection, status: "302 Found", location: Self.failed("auth_failed"))
        }
        reply(connection, status: "302 Found", location: Self.destination(http.value(forHTTPHeaderField: "Location")))
    }

    /// The request for the real server: only the callback's own path is passed on.
    static func forward(_ request: RelayRequest, redirect: URL, server: URL) -> URLRequest? {
        guard ["GET", "POST"].contains(request.method),
              let target = URLComponents(string: request.target), target.host == nil,
              target.percentEncodedPath == redirect.path(percentEncoded: true),
              var url = URLComponents(url: server.appending(path: redirect.path), resolvingAgainstBaseURL: false) else { return nil }
        url.percentEncodedQuery = target.percentEncodedQuery
        guard let final = url.url else { return nil }
        var forwarded = URLRequest(url: final)
        forwarded.httpMethod = request.method
        forwarded.timeoutInterval = 30
        if request.method == "POST" {
            forwarded.httpBody = request.body
            forwarded.setValue(request.contentType, forHTTPHeaderField: "Content-Type")
        }
        return forwarded
    }

    /// The server ends a sign-in at the app's scheme. Anything else is its own login
    /// page, at an address the phone can't open: keep the reason, drop the page.
    static func destination(_ location: String?) -> String {
        guard let location, let url = URLComponents(string: location) else { return failed("auth_failed") }
        if location.hasPrefix(BrowserSignInCallback.prefix) { return location }
        return failed(url.queryItems?.first { $0.name == "error" }?.value ?? "auth_failed")
    }

    private static func failed(_ code: String) -> String {
        var url = URLComponents(string: BrowserSignInCallback.address)!
        url.queryItems = [URLQueryItem(name: "error", value: code)]
        return url.string!
    }

    private func reply(_ connection: NWConnection, status: String, location: String? = nil) {
        var head = "HTTP/1.1 \(status)\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n"
        // Header injection: a Location is one line, whatever the server sent.
        if let location, !location.contains(where: \.isNewline) { head += "Location: \(location)\r\n" }
        connection.send(content: Data((head + "\r\n").utf8), completion: .contentProcessed { _ in connection.cancel() })
    }
}

enum BrowserSignInCallback {
    static let address = "optio://auth/callback"
    static let prefix = address + "?"
}

/// As much of HTTP/1.1 as a browser's redirect needs.
struct RelayRequest: Equatable {
    var method: String
    var target: String
    var contentType: String?
    var body = Data()

    enum Parsed: Equatable { case partial, invalid, complete(RelayRequest) }

    static let limit = 2_000_000

    static func parse(_ data: Data) -> Parsed {
        guard data.count <= limit else { return .invalid }
        guard let end = data.range(of: Data("\r\n\r\n".utf8)) else { return data.count > 65_536 ? .invalid : .partial }
        guard let head = String(data: data[data.startIndex..<end.lowerBound], encoding: .utf8) else { return .invalid }
        let lines = head.components(separatedBy: "\r\n")
        let start = lines[0].split(separator: " ")
        guard start.count == 3, start[2].hasPrefix("HTTP/1.") else { return .invalid }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { return .invalid }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        guard headers["transfer-encoding"] == nil else { return .invalid }
        guard let length = Int(headers["content-length"] ?? "0"), (0...limit).contains(length) else { return .invalid }
        let body = data[end.upperBound...]
        guard body.count >= length else { return .partial }
        return .complete(RelayRequest(method: String(start[0]), target: String(start[1]),
                                      contentType: headers["content-type"], body: Data(body.prefix(length))))
    }
}

/// Hands the server's redirect back instead of following it.
private final class KeepRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
