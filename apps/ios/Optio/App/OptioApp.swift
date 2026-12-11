import SwiftUI

@main
struct OptioApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var session = SessionStore()
    @AppStorage(AppAppearance.storageKey) private var appearance: AppAppearance = .system

    var body: some Scene {
        WindowGroup {
            RootView()
                .devCanvas()
                .environment(session)
                .tint(AppTheme.accent)
                .preferredColorScheme(appearance.colorScheme)
                .task {
                    AppRefresh.register()
                    PushRegistrar.shared.attach(session: session)
                    await session.restore()
                }
        }
    }
}

extension View {
    /// DEBUG: `SIMCTL_CHILD_OPTIO_DEV_CANVAS=669x951` (or the launch argument
    /// `--optio-dev-canvas=669x951`) draws the app in a
    /// canvas of that size (points), centred on a larger simulator — how a
    /// screen there is no simulator for (an open iPhone Duo is about 669×951)
    /// gets looked at from the CLI. Size classes are the host device's.
    @ViewBuilder
    func devCanvas() -> some View {
        #if DEBUG
        if let size = DevCanvas.size {
            ZStack {
                Color.black.ignoresSafeArea()
                    .accessibilityElement()
                    .accessibilityIdentifier("dev-canvas")
                self
                    .frame(width: size.width, height: size.height)
                    .clipShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
            }
        } else {
            self
        }
        #else
        self
        #endif
    }
}

#if DEBUG
enum DevCanvas {
    static let size: CGSize? = {
        // UI tests pass it as an argument: Xcode can relaunch their app without its environment.
        let prefix = "--optio-dev-canvas="
        let argument = ProcessInfo.processInfo.arguments.first { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
        guard let raw = argument ?? ProcessInfo.processInfo.environment["OPTIO_DEV_CANVAS"] else { return nil }
        let parts = raw.lowercased().split(separator: "x").compactMap { Double($0) }
        guard parts.count == 2, parts[0] >= 200, parts[1] >= 200 else { return nil }
        return CGSize(width: parts[0], height: parts[1])
    }()
}
#endif
