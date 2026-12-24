import SwiftUI

/// First-run screen: pair this phone with your Optio server.
///
/// Address first: the server then says how it lets people in, and the screen offers
/// exactly that (Google, GitHub, a directory password, …) with an API key always
/// available. Errors say precisely what failed.
struct SignInView: View {
    /// `.first` is the root auth gate (no servers yet); `.add` pairs another server from
    /// a sheet and asks for a name + colour so the two are told apart everywhere.
    enum Mode { case first, add }

    let mode: Mode
    @Environment(SessionStore.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var serverURL = ""
    @State private var token = ""
    @State private var name = ""
    @State private var color: ServerColor = .slate
    @State private var busy = false
    @State private var error: SignInError?
    @State private var showHelp = false
    /// What the server at `optionsURL` offers; nil until it has answered.
    @State private var options: SignInOptions?
    @State private var optionsURL: URL?
    @State private var useKey = false
    @State private var username = ""
    @State private var password = ""
    @State private var browser = BrowserSignIn()
    @FocusState private var focus: Field?

    private enum Field { case server, token, name, username, password }

    init(mode: Mode = .first) {
        self.mode = mode
        if mode == .first {
            _serverURL = State(initialValue: UserDefaults.standard.string(forKey: "optio.lastServerURL") ?? "")
        }
    }

    enum SignInError: Equatable {
        case badURL, unreachable(String), rejected, other(String)

        var message: String {
            switch self {
            case .badURL: return "Enter the server address, including the port if it isn't 443."
            case .unreachable(let host): return "Couldn't reach \(host). Check the address, and that this phone is on the same network or Tailscale. A server without HTTPS needs http:// in front."
            case .rejected: return "The server rejected that token. Create a new one in the web app under Settings › API keys."
            case .other(let m): return m
            }
        }
    }

    var body: some View {
        if mode == .add {
            NavigationStack {
                form
                    .navigationTitle("Add Server")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                    }
            }
            .onAppear { color = ServerColor.next(avoiding: session.servers.map(\.color)) }
        } else {
            form
        }
    }

    private var form: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if mode == .first {
                    identity
                        .padding(.top, 56)
                        .padding(.bottom, 40)
                } else {
                    addIntro
                        .padding(.top, 20)
                        .padding(.bottom, 28)
                }

                if mode == .add {
                    field("Name", systemImage: "laptopcomputer") {
                        TextField(normalizedURL.map(ServerProfile.defaultName(for:)) ?? "MacBook Pro", text: $name)
                            .textInputAutocapitalization(.words)
                            .autocorrectionDisabled()
                            .focused($focus, equals: .name)
                            .submitLabel(.next)
                            .onSubmit { focus = .server }
                    }
                    .padding(.bottom, 14)
                    VStack(alignment: .leading, spacing: 8) {
                        Label("Colour", systemImage: "circle.hexagongrid")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.secondary)
                        ServerColorPicker(selection: $color)
                    }
                    .padding(.bottom, 14)
                }

                field("Server", systemImage: "network") {
                    TextField("laptop.tailnet.ts.net", text: $serverURL)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.body.monospaced())
                        .focused($focus, equals: .server)
                        .submitLabel(.continue)
                        .onSubmit { Task { await lookUp() } }
                        .disabled(busy)
                }

                if offered != nil {
                    signInChoices
                        .padding(.top, 24)
                        .transition(.opacity)
                }

                if let error {
                    Text(error.message)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .padding(.top, 10)
                        .transition(.opacity)
                }

                if offered == nil {
                    primary("Continue", enabled: normalizedURL != nil) { await lookUp() }
                        .padding(.top, 24)
                }

                help
                    .padding(.top, 28)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 40)
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Color(.systemBackground))
        .animation(.easeOut(duration: 0.2), value: error)
        .onAppear { if serverURL.isEmpty { focus = mode == .add ? .name : .server } }
    }

    // MARK: - Ways in

    /// The options, while the address is still the one they came from.
    private var offered: SignInOptions? { optionsURL == normalizedURL ? options : nil }

    @ViewBuilder
    private var signInChoices: some View {
        let providers = offered?.usable ?? []
        let browsers = providers.filter { !$0.usesPassword }
        let directory = providers.first { $0.usesPassword }
        VStack(alignment: .leading, spacing: 12) {
            ForEach(browsers) { provider in
                Button {
                    Task { await signIn(with: provider) }
                } label: {
                    Text("Continue with \(provider.displayName)")
                        .fontWeight(.semibold)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
                .disabled(busy)
            }
            if let directory { passwordForm(directory) }
            if providers.isEmpty {
                Text(noProviderReason)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                keyForm
            } else if useKey {
                keyForm
            } else {
                Button("Use an API key instead") { useKey = true; focus = .token }
                    .font(.subheadline)
                    .disabled(busy)
                    .padding(.top, 4)
            }
            if busy {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Connecting to \(hostLabel)…").font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var noProviderReason: String {
        offered?.providers.isEmpty == false
            ? "This server needs an update before the app can use its sign-in. Connect with an API key for now."
            : "This server has no sign-in provider set up. Connect with an API key."
    }

    private var keyForm: some View {
        VStack(alignment: .leading, spacing: 14) {
            field("API key", systemImage: "key") {
                SecureField("optio_pat_…", text: $token)
                    .textContentType(.password)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.body.monospaced())
                    .focused($focus, equals: .token)
                    .submitLabel(.go)
                    .onSubmit { Task { await submitKey() } }
            }
            primary(mode == .add ? "Add server" : "Connect", enabled: !trimmedKey.isEmpty) { await submitKey() }
        }
    }

    private func passwordForm(_ provider: SignInProvider) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            field(provider.displayName, systemImage: "person") {
                TextField("Username", text: $username)
                    .textContentType(.username)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focus, equals: .username)
                    .submitLabel(.next)
                    .onSubmit { focus = .password }
            }
            field("Password", systemImage: "lock") {
                SecureField("Password", text: $password)
                    .textContentType(.password)
                    .focused($focus, equals: .password)
                    .submitLabel(.go)
                    .onSubmit { Task { await signIn(with: provider) } }
            }
            if normalizedURL?.scheme?.lowercased() == "http" {
                Label("This address doesn't use HTTPS, so your password travels unencrypted. Use it only on a network you trust, or over Tailscale.",
                      systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            primary("Sign in", enabled: !username.isEmpty && !password.isEmpty) { await signIn(with: provider) }
        }
    }

    private func primary(_ title: String, enabled: Bool, action: @escaping () async -> Void) -> some View {
        Button {
            Task { await action() }
        } label: {
            HStack(spacing: 8) {
                if busy, offered == nil { ProgressView().tint(.white) }
                Text(title).fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .disabled(busy || !enabled)
    }

    // MARK: - Pieces

    private var addIntro: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Pair another Optio instance")
                .font(.title2.weight(.semibold))
            Text("A second laptop, a cluster, a teammate's box. The name and colour label its items wherever servers are shown together.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
    }

    private var identity: some View {
        VStack(alignment: .leading, spacing: 18) {
            ZStack {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(AppTheme.accent.opacity(0.14))
                BotGlyph()
                    .fill(AppTheme.accent, style: FillStyle(eoFill: true))
                    .padding(17)
            }
            .frame(width: 72, height: 72)

            VStack(alignment: .leading, spacing: 6) {
                Text("Optio")
                    .font(.system(size: 40, weight: .bold))
                    .tracking(-1)
                Text("Remote control for your agents.")
                    .font(.title3)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func field<Content: View>(_ label: String, systemImage: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(label, systemImage: systemImage)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
            content()
                .padding(.horizontal, 14)
                .padding(.vertical, 13)
                .background(.fill.tertiary, in: Radius.innerShape)
        }
    }

    private var help: some View {
        DisclosureGroup(isExpanded: $showHelp) {
            VStack(alignment: .leading, spacing: 10) {
                helpRow("On Tailscale, the address is your Mac's name, like", code: "https://laptop.tailnet.ts.net")
                helpRow("On the same Wi-Fi, use your Mac's local name and the API's port, like", code: "http://my-mac.local:30400")
                helpRow("API keys come from the web app under Settings › API keys.", code: nil)
            }
            .padding(.top, 10)
        } label: {
            Text("Which address do I use?")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .tint(.secondary)
    }

    private func helpRow(_ text: String, code: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(text).font(.footnote).foregroundStyle(.secondary)
            if let code {
                Text(code).font(.footnote.monospaced()).textSelection(.enabled)
            }
        }
    }

    // MARK: - Logic

    private var normalizedURL: URL? {
        var raw = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        if !raw.contains("://") { raw = "https://" + raw }
        guard let url = URL(string: raw), url.host != nil else { return nil }
        return url
    }

    private var hostLabel: String { normalizedURL?.host ?? "server" }
    private var trimmedKey: String { token.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Asks the server how it lets people in. With sign-in off there is nothing to
    /// ask the person, so it connects.
    private func lookUp() async {
        await attempt { url in
            let api = APIClient()
            api.configure(baseURL: url, token: nil, workspaceId: nil)
            let found = try await api.signInOptions()
            if found.authDisabled { return try await connect(url, key: "dev") }
            focus = nil
            useKey = false
            options = found
            optionsURL = url
        }
    }

    private func submitKey() async {
        guard !trimmedKey.isEmpty else { return }
        await attempt { try await connect($0, key: trimmedKey) }
    }

    private func signIn(with provider: SignInProvider) async {
        await attempt { url in
            let device = UIDevice.current.model
            let key: String
            if provider.usesPassword {
                let api = APIClient()
                api.configure(baseURL: url, token: nil, workspaceId: nil)
                do {
                    key = try await api.passwordSignIn(username: username, password: password, device: device)
                } catch let refusal as APIError where [401, 403, 429].contains(refusal.status) {
                    // The server's own words: a wrong password is not a rejected key.
                    error = .other(refusal.message)
                    return
                }
                password = ""
            } else {
                key = try await browser.signIn(to: url, provider: provider, device: device)
            }
            try await connect(url, key: key)
        }
    }

    private func connect(_ url: URL, key: String) async throws {
        try await session.addServer(url: url, token: key,
                                    name: mode == .add ? name : nil, color: mode == .add ? color : nil)
        UserDefaults.standard.set(url.absoluteString, forKey: "optio.lastServerURL")
        if mode == .add { dismiss() }
    }

    private func attempt(_ action: (URL) async throws -> Void) async {
        guard !busy else { return }
        guard let url = normalizedURL else { error = .badURL; return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await action(url)
        } catch let e as SignInFlowError {
            error = e.errorDescription.map(SignInError.other)
        } catch let e as APIError where e.isUnauthorized {
            error = .rejected
        } catch let e as APIError where e.status == 0 && e.urlCode != nil {
            error = .unreachable(url.host ?? serverURL)
        } catch let e as APIError where e.status == 0 {
            error = .other("\(url.host ?? serverURL) answered, but not like an Optio server. Check the address and port.")
        } catch {
            self.error = .other(ErrorText.humanize(error))
        }
    }
}

/// The lucide "bot" outline used for the app icon, as a Shape (24-unit grid).
