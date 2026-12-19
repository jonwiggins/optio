import SwiftUI

/// Summaries use each agent's own observations, including the recorded span
/// between events. Missing usage has no implied dollar value.
struct SubagentSummary {
    let agent: SessionSubagent

    var tone: Tone {
        switch agent.status {
        case .running: .working
        case .completed: .success
        case .interrupted: .warning
        case .failed: .danger
        default: .idle
        }
    }

    var status: String {
        agent.status == .unknown ? "Unknown" : agent.status.rawValue.capitalized
    }

    var model: String {
        if let value = agent.usage?["model"]?.stringValue, !value.isEmpty { return value }
        switch agent.runtime {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .unknown: return "Unknown model"
        }
    }

    var cost: String? {
        guard let value = agent.usage?["costUsd"]?.doubleValue, value.isFinite, value >= 0 else { return nil }
        if value > 0 && value < 0.01 { return "<$0.01" }
        return String(format: "~$%.2f", value)
    }

    var metrics: String {
        var parts = [agent.toolCalls == 1 ? "1 tool call" : "\(Int(agent.toolCalls)) tool calls"]
        if let usage = agent.usage {
            let counts = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].compactMap { usage[$0]?.doubleValue }
            if counts.count == 4 { parts.append("\(InsightsFormat.tokens(counts.reduce(0, +))) tokens") }
        }
        if let start = agent.startedAt?.isoDate, let end = agent.lastActivityAt?.isoDate, end > start {
            parts.append(InsightsFormat.duration(end.timeIntervalSince(start)))
        }
        return parts.joined(separator: " · ")
    }
}

private struct SubagentRow: View {
    let agent: SessionSubagent
    let parent: String?

    var body: some View {
        let summary = SubagentSummary(agent: agent)
        HStack(alignment: .top, spacing: Spacing.s) {
            GlyphView(glyph: .agent(agent.runtime == .claude ? "claude-code" : "codex"), size: 20)
            VStack(alignment: .leading, spacing: 4) {
                Text(agent.name).font(.subheadline.weight(.semibold)).lineLimit(2)
                HStack(spacing: 6) {
                    StateDot(tone: summary.tone)
                    Text(summary.status).fontWeight(.medium)
                    Text(summary.model).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                Text(summary.metrics).foregroundStyle(.secondary).monospacedDigit()
                if let parent {
                    Label("From \(parent)", systemImage: "arrow.turn.down.right").foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .font(.caption)
            .frame(maxWidth: .infinity, alignment: .leading)
            if let cost = summary.cost {
                Text(cost).font(.caption.weight(.medium)).monospacedDigit().accessibilityLabel("Estimated cost \(cost)")
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

struct SubagentPicker: View {
    let agents: [SessionSubagent]
    let current: SessionSubagent
    @Binding var selection: String?
    @State private var showing = false

    var body: some View {
        let names = Dictionary(agents.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        let row = SubagentRow(agent: current, parent: current.parentId.flatMap { names[$0] })
        if agents.count < 2 {
            row
        } else {
            Button { showing = true } label: {
                HStack {
                    row
                    Image(systemName: "chevron.up.chevron.down").font(.caption).foregroundStyle(.secondary)
                }
                .padding(Spacing.m)
                .background(Surface.card, in: Radius.smallShape)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Switch subagents")
            .popover(isPresented: $showing) {
                NavigationStack {
                    List(agents, id: \.id) { agent in
                        Button {
                            selection = agent.id
                            showing = false
                        } label: {
                            HStack {
                                SubagentRow(agent: agent, parent: agent.parentId.flatMap { names[$0] })
                                if current.id == agent.id {
                                    Image(systemName: "checkmark").foregroundStyle(AppTheme.accent)
                                }
                            }
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(current.id == agent.id ? .isSelected : [])
                    }
                    .listStyle(.plain)
                    .navigationTitle("Subagents (\(agents.count))")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { showing = false } } }
                }
                .frame(idealWidth: 390, idealHeight: 440)
                .presentationDetents([.medium, .large])
            }
        }
    }
}
