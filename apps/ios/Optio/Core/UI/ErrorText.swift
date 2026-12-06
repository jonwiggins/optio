import SwiftUI

/// What went wrong, in words a person can act on. Every error the app shows
/// goes through here, so a raw `localizedDescription` ("cancelled", "The
/// operation couldn't be completed", "… (HTTP 0)") never reaches the screen.
enum ErrorText {
    struct Presentation: Equatable {
        /// What happened, short enough for one line.
        var title: String
        /// Why, or what to do about it.
        var detail: String?
        var symbol: String
        /// Trying again can help (not: no permission, gone, not understood).
        var retryable: Bool

        /// One string, for a toast or a line of text.
        var sentence: String {
            guard let detail, !detail.isEmpty else { return title }
            let stop = title.last.map { ".!?…".contains($0) } ?? false
            return title + (stop ? " " : ". ") + detail
        }
    }

    /// A request that was called off (the screen went away, a newer refresh
    /// replaced it) did not fail: there is nothing to tell anyone.
    static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let api = error as? APIError { return api.urlCode == .cancelled }
        let ns = error as NSError
        return ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled
    }

    /// How to show `error`; nil when it is a cancellation and nothing should show.
    /// `what` names what was being loaded ("the overview", "sessions"): the
    /// title then says so, and the cause moves to the detail.
    static func present(_ error: Error, what: String? = nil) -> Presentation? {
        if isCancellation(error) { return nil }
        var cause = cause(of: error, what: what)
        guard let what, !cause.namesSubject else { return cause.presentation }
        // "Couldn't load the overview" / "You're offline. Check Wi‑Fi or cellular…"
        cause.presentation.detail = cause.presentation.sentence
        cause.presentation.title = "Couldn't load \(subject(what))"
        return cause.presentation
    }

    /// `what` as it reads after "Couldn't load": "this session", "sessions",
    /// "the overview", "this MCP server".
    static func subject(_ what: String) -> String {
        let (noun, article) = bare(what)
        if let article { return "\(article) \(noun)" }
        let uncountable: Set<String> = ["work", "usage", "activity", "analytics", "cost analytics"]
        if noun == "pod detail" { return "this pod" }
        return noun.hasSuffix("s") || uncountable.contains(noun) ? noun : "this \(noun)"
    }

    /// The noun without its article, first letter lowered unless it is an acronym.
    private static func bare(_ what: String) -> (noun: String, article: String?) {
        var noun = what.trimmingCharacters(in: .whitespaces)
        var article: String?
        for candidate in ["the", "this", "your"] where noun.lowercased().hasPrefix(candidate + " ") {
            article = candidate
            noun = String(noun.dropFirst(candidate.count + 1))
        }
        let letters = Array(noun)
        if letters.count > 1, letters[0].isUppercase, !letters[1].isUppercase { noun = letters[0].lowercased() + String(letters.dropFirst()) }
        return (noun, article)
    }

    /// One line of text for `error`; nil for a cancellation.
    static func message(_ error: Error, what: String? = nil) -> String? {
        present(error, what: what)?.sentence
    }

    /// `message`, for callers that need a string whatever happens.
    static func humanize(_ error: Error, what: String? = nil) -> String {
        message(error, what: what) ?? "Stopped before it finished."
    }

    /// "Couldn't save the secret" + why. Nil for a cancellation.
    static func message(_ error: Error, doing action: String) -> String? {
        guard let cause = present(error) else { return nil }
        return "\(action). \(cause.sentence)"
    }

    // MARK: Causes

    private struct Cause {
        var presentation: Presentation
        /// The title already says what was being loaded ("That session no longer exists").
        var namesSubject = false
    }

    private static func cause(of error: Error, what: String?) -> Cause {
        if error is DecodingError { return Cause(presentation: notUnderstood) }
        if let api = error as? APIError {
            if api.status == 0 {
                if let code = api.urlCode { return Cause(presentation: network(code)) }
                let m = api.message.lowercased()
                if m.contains("decod") || m.contains("parse") { return Cause(presentation: notUnderstood) }
                return Cause(presentation: unreachable)
            }
            return http(api, what: what)
        }
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain { return Cause(presentation: network(URLError.Code(rawValue: ns.code))) }
        if let described = (error as? LocalizedError)?.errorDescription, !described.isEmpty {
            return Cause(presentation: Presentation(title: described, detail: nil, symbol: "exclamationmark.circle", retryable: true))
        }
        return Cause(presentation: Presentation(title: "Something went wrong", detail: "Try again.", symbol: "exclamationmark.circle", retryable: true))
    }

    private static let notUnderstood = Presentation(
        title: "The server sent something this version of the app doesn't understand",
        detail: "Update the app, or the server, so they match.", symbol: "exclamationmark.triangle", retryable: false)

    private static let unreachable = Presentation(
        title: "Can't reach the server", detail: "It may be down, or not reachable from this network.",
        symbol: "wifi.exclamationmark", retryable: true)

    private static func network(_ code: URLError.Code) -> Presentation {
        switch code {
        case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff:
            return Presentation(title: "You're offline", detail: "Check Wi‑Fi or cellular, then try again.", symbol: "wifi.slash", retryable: true)
        case .networkConnectionLost:
            return Presentation(title: "The connection dropped", detail: "Try again.", symbol: "wifi.exclamationmark", retryable: true)
        case .timedOut:
            return Presentation(title: "The server took too long to answer", detail: "It may be busy, or not reachable from this network.",
                                symbol: "clock.badge.exclamationmark", retryable: true)
        case .cannotFindHost, .dnsLookupFailed:
            return Presentation(title: "Can't find the server", detail: "Check its address, and that this device is on the right network (a VPN or tailnet).",
                                symbol: "wifi.exclamationmark", retryable: true)
        case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
             .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired:
            return Presentation(title: "Couldn't make a secure connection", detail: "The server's certificate wasn't accepted.",
                                symbol: "lock.trianglebadge.exclamationmark", retryable: true)
        case .appTransportSecurityRequiresSecureConnection:
            return Presentation(title: "This address isn't allowed over plain HTTP", detail: "Use the server's https:// address.",
                                symbol: "lock.trianglebadge.exclamationmark", retryable: false)
        case .badURL, .unsupportedURL:
            return Presentation(title: "That server address isn't valid", detail: "Check it in the server's settings.", symbol: "link", retryable: false)
        case .badServerResponse, .cannotParseResponse, .cannotDecodeContentData, .cannotDecodeRawData, .zeroByteResource:
            return Presentation(title: "The server's answer couldn't be read", detail: "Something between this device and the server may be interfering. Try again.",
                                symbol: "exclamationmark.triangle", retryable: true)
        default:
            return unreachable
        }
    }

    private static func http(_ api: APIError, what: String?) -> Cause {
        // What the server said, when it said something of its own (not just the status' name).
        let said: String? = {
            let m = api.message.trimmingCharacters(in: .whitespacesAndNewlines)
            let generic = HTTPURLResponse.localizedString(forStatusCode: api.status)
            return m.isEmpty || m.caseInsensitiveCompare(generic) == .orderedSame || m.count > 240 ? nil : m
        }()
        func plain(_ title: String, _ detail: String?, _ symbol: String = "exclamationmark.circle", retry: Bool = false) -> Cause {
            Cause(presentation: Presentation(title: title, detail: detail, symbol: symbol, retryable: retry))
        }
        switch api.status {
        case 401:
            return plain("You're signed out", "This server no longer accepts the saved sign-in. Sign in again.", "lock")
        case 403:
            return plain("You don't have permission for this", said, "lock")
        case 404:
            if let what {
                var one = bare(what).noun
                if one == "pod detail" { one = "pod" }
                if one.hasSuffix("s"), !one.hasSuffix("ss"), !["analytics", "cost analytics"].contains(one) { one = String(one.dropLast()) }
                var cause = plain("That \(one) no longer exists", "It may have been deleted.", "questionmark.folder")
                cause.namesSubject = true
                return cause
            }
            return plain("That no longer exists", said ?? "It may have been deleted.", "questionmark.folder")
        case 408, 504:
            return plain("The server took too long to answer", "Try again in a moment.", "clock.badge.exclamationmark", retry: true)
        case 409:
            return plain(said ?? "That conflicts with something that already exists", nil)
        case 413:
            return plain("That's too large to send", said)
        case 429:
            return plain("Too many requests", "The server is asking this device to slow down. Wait a moment, then try again.", "hourglass", retry: true)
        case 502, 503:
            return plain("The server is unavailable", "It may be restarting. Try again in a moment.", "wifi.exclamationmark", retry: true)
        case 500...599:
            return plain("The server hit an error", said, "exclamationmark.triangle", retry: true)
        default:
            // 400, 422 and the like: the server's own sentence is the useful part.
            return plain(said ?? "The server didn't accept that", said == nil ? "HTTP \(api.status)." : nil)
        }
    }
}

extension Error {
    /// Text for this error, or nil when it is a cancellation: assign it to a
    /// `String?` that drives a toast and a cancelled request shows nothing.
    var userMessage: String? { ErrorText.message(self) }
}

/// An error inline: what happened, why, and a way to try again. Shows nothing
/// for a cancelled request.
struct ErrorRow: View {
    let error: Error
    var what: String? = nil
    var retry: (() -> Void)?

    init(error: Error, what: String? = nil, retry: (() -> Void)? = nil) {
        self.error = error
        self.what = what
        self.retry = retry
    }

    var body: some View {
        if let shown = ErrorText.present(error, what: what) {
            ErrorNotice(shown, retry: retry)
        }
    }
}

/// A screen that could not load at all: the failure, centred where the content
/// would be, with the way to try again. (A row at the top of an empty list
/// reads as a list with one odd item.) Pull to refresh works too.
struct ErrorPage: View {
    let error: Error
    var what: String? = nil
    var retry: (() -> Void)?

    init(error: Error, what: String? = nil, retry: (() -> Void)? = nil) {
        self.error = error
        self.what = what
        self.retry = retry
    }

    var body: some View {
        ScrollView {
            if let shown = ErrorText.present(error, what: what) {
                VStack(spacing: Spacing.l) {
                    Image(systemName: shown.symbol)
                        .font(.system(size: 30, weight: .medium))
                        .foregroundStyle(Tone.danger.textStyle)
                        .frame(width: 72, height: 72)
                        .background(Tone.danger.textStyle.opacity(0.12), in: Circle())
                        .accessibilityHidden(true)
                    VStack(spacing: Spacing.xs) {
                        Text(shown.title)
                            .font(.title3.weight(.semibold))
                        if let detail = shown.detail {
                            Text(detail)
                                .font(.subheadline)
                                .foregroundStyle(AppTheme.secondaryText)
                        }
                    }
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .combine)
                    if let retry, shown.retryable {
                        Button("Try again", action: retry)
                            .font(.subheadline.weight(.semibold))
                            .buttonStyle(.borderedProminent)
                            .buttonBorderShape(.capsule)
                            .tint(AppTheme.accent)
                    }
                }
                .padding(Spacing.xl)
                .frame(maxWidth: 420)
                .frame(maxWidth: .infinity)
                .containerRelativeFrame(.vertical) { height, _ in height * 0.8 }
                .accessibilityIdentifier("error-page")
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Surface.page)
    }
}

/// The drawn form of an error (or any failure a screen words itself).
struct ErrorNotice: View {
    let shown: ErrorText.Presentation
    var retry: (() -> Void)?

    init(_ shown: ErrorText.Presentation, retry: (() -> Void)? = nil) {
        self.shown = shown
        self.retry = retry
    }

    /// A failure with its own wording.
    init(title: String, detail: String? = nil, symbol: String = "exclamationmark.circle", retry: (() -> Void)? = nil) {
        self.init(ErrorText.Presentation(title: title, detail: detail, symbol: symbol, retryable: retry != nil), retry: retry)
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: Spacing.m) { mark; words; action }
            // Large text, a narrow column: the button goes under the words.
            HStack(alignment: .top, spacing: Spacing.m) {
                mark
                VStack(alignment: .leading, spacing: Spacing.s) { words; action }
            }
        }
        .padding(.vertical, Spacing.xs)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("error-notice")
    }

    private var mark: some View {
        Image(systemName: shown.symbol)
            .font(.body.weight(.medium))
            .foregroundStyle(Tone.danger.textStyle)
            .frame(width: 32, height: 32)
            .background(Tone.danger.textStyle.opacity(0.12), in: Circle())
            .accessibilityHidden(true)
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(shown.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
            if let detail = shown.detail {
                Text(detail)
                    .font(.footnote)
                    .foregroundStyle(AppTheme.secondaryText)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var action: some View {
        if let retry, shown.retryable {
            Button("Try again", action: retry)
                .font(.footnote.weight(.semibold))
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .controlSize(.small)
                .tint(AppTheme.accent)
        }
    }
}
