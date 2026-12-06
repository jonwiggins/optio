import SwiftUI

/// Auth gate: shows sign-in until at least one server URL + token pair has been
/// verified. The signed-in shell is keyed on `session.generation`, so switching
/// servers rebuilds every screen with fresh state for the new instance; the Live
/// Activity host sits outside that key and follows the switch instead of restarting.
struct RootView: View {
    @Environment(SessionStore.self) private var session
    /// One usage poller for the whole shell; `observesUsage()` views bind it to the active client.
    @State private var usage = UsageStore()

    var body: some View {
        Group {
            switch session.phase {
            case .restoring:
                ConnectingView(server: session.activeServer?.name)
            case .signedOut:
                SignInView(mode: .first)
            case .signedIn:
                MainTabView()
                    .id(session.generation)
                    .modifier(LiveActivityHost())
                    .environment(session.api)
                    .environment(session.events)
                    .environment(usage)
            }
        }
        .scrollContentBackground(.hidden)
        // Fill the window whatever is inside: a background sized to a small
        // child shows as a patch of page colour on the window's black.
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Surface.page.ignoresSafeArea())
        .tint(AppTheme.accent)
        .animation(.default, value: session.phase)
    }
}

/// The first screen of a launch with a saved server: the mark, and who is being
/// asked. It matches the launch screen's background, so the app appears to
/// arrive in place rather than flash through a spinner.
struct ConnectingView: View {
    var server: String?
    @State private var breathing = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: Spacing.xl) {
            ZStack {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(AppTheme.accent.opacity(0.14))
                BotGlyph()
                    .fill(AppTheme.accent, style: FillStyle(eoFill: true))
                    .padding(21)
            }
            .frame(width: 88, height: 88)
            .scaleEffect(breathing ? 1.04 : 1)
            .accessibilityHidden(true)

            VStack(spacing: Spacing.s) {
                Text("Optio")
                    .font(.system(size: 34, weight: .bold))
                    .tracking(-0.8)
                HStack(spacing: Spacing.s) {
                    ProgressView().controlSize(.small)
                    Text(server.map { "Connecting to \($0)…" } ?? "Connecting…")
                        .font(.subheadline)
                        .foregroundStyle(AppTheme.secondaryText)
                        .lineLimit(2).multilineTextAlignment(.center)
                        .truncationMode(.middle)
                }
            }
        }
        .padding(Spacing.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Surface.page.ignoresSafeArea())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("connecting")
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true)) { breathing = true }
        }
    }
}
