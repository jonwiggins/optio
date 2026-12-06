import SwiftUI
import Observation

enum PromptKind: String, CaseIterable, Identifiable {
    case prompt, review, job, task
    var id: String { rawValue }

    var label: String {
        switch self {
        case .prompt: return "Coding prompt"
        case .review: return "Code review"
        case .job: return "Standalone task prompt"
        case .task: return "Repo task blueprint"
        }
    }

    var shortLabel: String {
        switch self {
        case .prompt: return "Coding"
        case .review: return "Review"
        case .job: return "Standalone"
        case .task: return "Tasks"
        }
    }

    static func label(for raw: String?) -> String {
        raw.flatMap(PromptKind.init(rawValue:))?.label ?? (raw ?? "prompt")
    }
}

@Observable
@MainActor
final class PromptsListModel {
    var templates: [PromptTemplateRow] = []
    var filter: String = "all"
    var loading = false
    var error: Error?

    var visible: [PromptTemplateRow] {
        filter == "all" ? templates : templates.filter { $0.kind == filter }
    }

    func load(api: APIClient) async {
        loading = templates.isEmpty
        defer { loading = false }
        do {
            templates = try await api.listPromptTemplates()
            error = nil
        } catch {
            if !ErrorText.isCancellation(error) { self.error = error }
        }
    }
}

struct PromptsListView: View {
    @Environment(APIClient.self) private var api
    @Environment(MoreContext.self) private var context
    @State private var model = PromptsListModel()
    @State private var showEditor = false
    @State private var pendingDelete: PromptTemplateRow?
    @State private var errorMessage: String?

    private var filterOptions: [(String, String)] {
        [("all", "All")] + PromptKind.allCases.map { ($0.rawValue, $0.shortLabel) }
    }

    /// The organization's, the viewer's private ones and — for an admin — other people's by name.
    private var groups: ScopeGroups<PromptTemplateRow> {
        ScopeGroups.group(model.visible, viewerId: context.userId, isAdmin: context.isAdmin, owner: \.ownerUserId)
    }

    var body: some View {
        List {
            Section {
                ChipPicker(options: filterOptions, selection: $model.filter)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
            if model.loading {
                SkeletonRows()
            } else if let error = model.error, model.templates.isEmpty {
                ErrorRow(error: error, what: "prompts") { Task { await model.load(api: api) } }
            } else if model.visible.isEmpty {
                EmptyState(title: "No templates", systemImage: "text.quote",
                           message: model.filter == "all" ? "Create a reusable prompt template." : "No templates of this kind yet.")
            } else {
                ScopedSections(groups: groups, id: \.id, what: "prompts", footer: footer) { t, scope in
                    NavigationLink {
                        PromptDetailView(template: t) { await model.load(api: api) }
                    } label: {
                        row(t, scope)
                    }
                    .swipeActions(edge: .trailing) {
                        // The organization's prompts change with any member, a private one
                        // with its owner; an admin may delete someone else's (offboarding).
                        if ScopeRules.canDelete(scope, orgRule: context.isMember, isAdmin: context.isAdmin) {
                            Button(role: .destructive) { pendingDelete = t } label: {
                                Label("Delete", systemImage: "trash")
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Surface.page)
        .navigationTitle("Prompts")
        .toolbar {
            if context.isMember {
                ToolbarItem(placement: .primaryAction) {
                    Button { showEditor = true } label: { Label("New prompt", systemImage: "plus") }
                }
            }
        }
        .task { await model.load(api: api) }
        .refreshable { await model.load(api: api) }
        .sheet(isPresented: $showEditor) {
            PromptEditorSheet(template: nil) { await model.load(api: api) }
        }
        .confirmationDialog("Delete \"\(pendingDelete?.name ?? "")\"?", isPresented: Binding(
            get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }
        ), titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                guard let t = pendingDelete else { return }
                Task {
                    do {
                        try await api.deletePromptTemplate(t.id)
                        await model.load(api: api)
                    } catch {
                        errorMessage = error.moreDescription
                    }
                }
            }
        }
        .moreErrorAlert($errorMessage)
    }

    private func footer(_ scope: OwnerScope) -> String? {
        scope == .others ? "Other people's private prompts: only their work can use them and only they can change them." : nil
    }

    private func row(_ t: PromptTemplateRow, _ scope: OwnerScope) -> some View {
        OptioRow(
            title: t.name,
            meta: Text.meta([
                scope == .others ? "\(t.ownerName ?? "someone")'s" : nil,
                PromptKind(rawValue: t.kind ?? "")?.shortLabel ?? (t.kind ?? "prompt"),
                t.defaultAgentType.flatMap { $0.isEmpty ? nil : MoreAgentTypes.label($0) },
                t.description.flatMap { $0.isEmpty ? nil : $0 },
            ]),
            footer: t.template.map { Text($0.replacingOccurrences(of: "\n", with: " ")).font(.monoFootnote) },
            titleLineLimit: 1
        )
    }
}
