import SwiftUI

/// A persistent, readable turn state above the composer, even during silent
/// work: one quiet line, with room for whatever acts on it (Stop, the model).
struct ChatActivityView<Trailing: View>: View {
    let title: String
    var active = false
    var symbol = "checkmark.circle"
    /// A second, quieter clause after the state ("new messages wait their turn").
    var detail: String?
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                if active {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: symbol)
                }
                (Text(title).fontWeight(.medium)
                    + Text(detail.map { "  ·  \($0)" } ?? "").foregroundStyle(AppTheme.mutedText))
                    .lineLimit(2)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("chat-activity")
            Spacer(minLength: Spacing.s)
            trailing
        }
        .font(.caption)
        .foregroundStyle(AppTheme.secondaryText)
        .padding(.horizontal, Spacing.l + 2)
        .frame(minHeight: 28)
    }
}

extension ChatActivityView where Trailing == EmptyView {
    init(title: String, active: Bool = false, symbol: String = "checkmark.circle", detail: String? = nil) {
        self.init(title: title, active: active, symbol: symbol, detail: detail) { EmptyView() }
    }
}
