import SwiftUI

/// Transient confirmation capsule (sonner-style), floating on Liquid Glass.
/// Action failures use this too — never `.alert` for something that already happened.
struct ToastModifier: ViewModifier {
    let message: String?
    var tone: Tone = .working
    let dismiss: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .bottom) {
                if let message {
                    Button(action: dismiss) {
                        HStack(spacing: Spacing.m) {
                            if tone == .danger || tone == .success {
                                Image(systemName: tone == .danger ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                                    .foregroundStyle(tone.textStyle)
                            }
                            Text(message)
                                .font(.subheadline.weight(.medium))
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                            Image(systemName: "xmark")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, Spacing.l)
                        .padding(.vertical, Spacing.m)
                        .frame(minHeight: 44)
                        .contentShape(Radius.bubbleShape)
                        .floatingGlass(in: Radius.bubbleShape)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(message)
                    .accessibilityHint("Dismiss message")
                    .frame(maxWidth: 480)
                    .padding(.bottom, Spacing.m)
                    .padding(.horizontal, Spacing.l)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .task(id: message) {
                        // Changing messages cancels the old timer. A cancelled
                        // sleep must never dismiss the replacement.
                        if voiceOver {
                            AccessibilityNotification.Announcement(message).post()
                            return
                        }
                        try? await Task.sleep(for: .seconds(tone == .danger ? 6 : 2.5))
                        guard !Task.isCancelled else { return }
                        dismiss()
                    }
                }
            }
            .animation(reduceMotion ? .easeOut(duration: 0.15) : .snappy, value: message)
            .sensoryFeedback(tone == .danger ? .error : .success, trigger: message) { _, new in new != nil }
    }
}

extension View {
    func toast(_ message: String?, tone: Tone = .working, dismiss: @escaping () -> Void) -> some View {
        modifier(ToastModifier(message: message, tone: tone, dismiss: dismiss))
    }

    /// Back-compat name used by the Jobs / Reviews models.
    func transientMessage(_ message: String?, dismiss: @escaping () -> Void) -> some View {
        toast(message, dismiss: dismiss)
    }

    /// Shows an action error as a danger toast instead of an alert.
    func errorToast(_ error: Binding<Error?>) -> some View {
        toast(error.wrappedValue.flatMap { ErrorText.message($0) }, tone: .danger) { error.wrappedValue = nil }
    }

    func errorToast(_ message: Binding<String?>) -> some View {
        toast(message.wrappedValue, tone: .danger) { message.wrappedValue = nil }
    }
}
