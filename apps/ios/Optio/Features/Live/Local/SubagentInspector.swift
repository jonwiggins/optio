import SwiftUI

private struct SubagentList: Decodable { let agents: [SessionSubagent]; let backfilling: Bool? }
private struct SubagentPage: Decodable { let entries: [LocalTranscriptEntry] }

private struct SubagentPresentation: ViewModifier {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Binding var presented: Bool
    let inspector: () -> SubagentInspector

    func body(content: Content) -> some View {
        // On a Duo the hidden inspector can take over the session's side
        // toolbar when a pane expands. Keep phone presentations in a sheet.
        if sizeClass == .regular && UIDevice.current.userInterfaceIdiom != .phone {
            content.inspector(isPresented: $presented, content: inspector)
        } else {
            content.sheet(isPresented: $presented, content: inspector)
        }
    }
}

extension View {
    func subagentInspector(isPresented: Binding<Bool>, content: @escaping () -> SubagentInspector) -> some View {
        modifier(SubagentPresentation(presented: isPresented, inspector: content))
    }
}

/// Local sessions page history from the machine's persisted rows. Pod runs
/// carry the same snapshots and numbered entries on their existing log stream.
struct SubagentInspector: View {
    var sessionPath: String?
    var batches: [SubagentBatch] = []
    @Environment(APIClient.self) private var api
    @Environment(\.dismiss) private var dismiss
    @State private var sessionAgents: [SessionSubagent] = []
    @State private var selected: String?
    @State private var history: [LocalTranscriptEntry] = []
    @State private var loaded = false
    @State private var listError: String?
    @State private var historyError: String?
    @State private var showUsage = false

    private var agents: [SessionSubagent] {
        guard sessionPath == nil else { return sessionAgents }
        return Dictionary(batches.map { ($0.agent.id, $0.agent) }, uniquingKeysWith: { _, new in new }).values.sorted { $0.id < $1.id }
    }

    var body: some View {
        let agent = agents.first { $0.id == selected } ?? agents.first
        NavigationStack {
            VStack(alignment: .leading) {
                if let agent {
                    HStack {
                        GlyphView(glyph: .agent(agent.runtime == .claude ? "claude-code" : "codex"), size: 24)
                        Picker("Agent", selection: Binding(get: { agent.id }, set: { selected = $0 })) {
                            ForEach(agents, id: \.id) { Text($0.name).tag($0.id) }
                        }
                        .pickerStyle(.menu)
                    }
                    Text("\(agent.runtime.rawValue.capitalized) · \(agent.status.rawValue) · \(Int(agent.toolCalls)) tool calls")
                    if let parent = agent.parentId { Text("Parent: \(agents.first { $0.id == parent }?.name ?? parent)") }
                    if let u = agent.usage {
                        DisclosureGroup("Usage details", isExpanded: $showUsage) {
                            VStack(alignment: .leading) {
                                Text("\(u["model"]?.stringValue ?? "Model unavailable") · \(u["turns"]?.intValue ?? 0) API calls")
                                Text("\(u["inputTokens"]?.intValue ?? 0) input · \(u["outputTokens"]?.intValue ?? 0) output")
                                Text("\(u["cacheReadTokens"]?.intValue ?? 0) cache read · \(u["cacheWriteTokens"]?.intValue ?? 0) cache write")
                                Text(u["costUsd"]?.doubleValue.map { String(format: "Estimated cost $%.4f", $0) } ?? "Estimated cost unavailable")
                            }.frame(maxWidth: .infinity, alignment: .leading)
                        }
                    } else { Text("Usage unavailable") }
                    Divider()
                    let entries = sessionPath == nil ? podHistory(agent.id) : history
                    AgentLogView(entries: LocalTranscriptLog.entries(entries, terminalId: agent.id), autoScroll: false)
                        .id(agent.id)
                } else if loaded {
                    ContentUnavailableView("No subagents recorded", systemImage: "point.3.connected.trianglepath.dotted")
                } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
                if let error = historyError ?? listError { Text(error).foregroundStyle(.secondary) }
            }
            .font(.subheadline)
            .padding()
            .navigationTitle("Subagents")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .task(id: sessionPath) {
            guard let sessionPath else { loaded = true; return }
            repeat {
                do {
                    let page: SubagentList = try await api.get(sessionPath)
                    try Task.checkCancellation()
                    sessionAgents = page.agents
                    loaded = page.backfilling != true || !page.agents.isEmpty
                    listError = nil
                } catch { if !Task.isCancelled { self.listError = error.localizedDescription } }
                try? await Task.sleep(for: .seconds(4))
            } while !Task.isCancelled
        }
        .task(id: agent?.id) {
            history = []
            historyError = nil
            guard let sessionPath, let agent else { return }
            var after = 0
            repeat {
                do {
                    let page: SubagentPage = try await api.get("\(sessionPath)/\(agent.id)", query: ["after": String(after)])
                    try Task.checkCancellation()
                    historyError = nil
                    history.append(contentsOf: page.entries)
                    if let last = page.entries.last { after = Int(last.seq) }
                    if page.entries.count == 250 { continue }
                } catch { if !Task.isCancelled { self.historyError = error.localizedDescription } }
                try? await Task.sleep(for: .seconds(4))
            } while !Task.isCancelled
        }
    }

    private func podHistory(_ id: String) -> [LocalTranscriptEntry] {
        let rows = batches.filter { $0.agent.id == id }.flatMap(\.entries)
        return Dictionary(rows.map { ($0.seq, $0) }, uniquingKeysWith: { first, _ in first }).values.sorted { $0.seq < $1.seq }
    }

    static func batch(_ row: AgentLogEntry) -> SubagentBatch? {
        guard let value = row.metadata?["subagent"] ?? row.metadata?["frame"]?["batch"],
              let data = try? JSONEncoder().encode(value) else { return nil }
        return try? JSONDecoder().decode(SubagentBatch.self, from: data)
    }
}
