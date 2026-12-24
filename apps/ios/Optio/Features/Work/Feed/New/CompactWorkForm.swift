import SwiftUI

/// A display preference on this device. A server can have multiple users, and
/// users of two different servers can have the same ID (including in dev).
enum WorkFormLayout: String {
    case standard, compact

    static func preferenceKey(serverID: String?, userID: String?) -> String? {
        guard let serverID, let userID, !serverID.isEmpty, !userID.isEmpty else { return nil }
        return "optio.newWork.layout.\(serverID).\(userID)"
    }

    static func saved(for key: String?, defaults: UserDefaults = .standard) -> Self {
        guard let key, let value = defaults.string(forKey: key) else { return .standard }
        return Self(rawValue: value) ?? .standard
    }
}

extension WorkFormState {
    var compactWhen: String {
        guard draft.when == .schedule else { return summaryWhen }
        let cron = draft.trigger.cronExpression?.trimmingCharacters(in: .whitespaces) ?? ""
        if cron.isEmpty { return "Choose a schedule" }
        return WorkForm.cronPresets.first { $0.expr == cron }?.label ?? "\(cron) UTC"
    }

    var compactWhere: String {
        let count = draft.motePost.count
        return count == 0 ? locationSummary : "\(locationSummary) · Message board (\(count))"
    }

    private var locationSummary: String {
        if isLocal {
            guard let host else { return "Choose a machine" }
            let dir = WorkForm.shortDir(draft.location.localDir)
            let location = dir.isEmpty ? host.name : "\(host.name) · \(dir)"
            return host.state == .offline ? "\(location) · Offline" : location
        }
        guard draft.withRepo else { return summaryWhere }
        guard let repoRow else { return "Choose a repo" }
        return "\(repoRow.fullName) · \(draft.repoBranch)"
    }

    var compactWho: String {
        guard showsCredentials, let account = pickedCredential else { return summaryWho }
        return "\(summaryWho) · \(account.label)"
    }

    var compactAccess: String {
        let scope = draft.owner == .me ? "Private" : "Organization"
        let count = draft.podSecrets.count
        return count == 0 ? scope : "\(scope) · \(count) \(count == 1 ? "secret" : "secrets")"
    }

    var compactThen: String {
        guard let merge = prPlan?.steps.first(where: { $0.key == .merge }) else { return summaryThen }
        return "\(summaryThen) · \(merge.on ? "Auto-merge" : "Manual merge")"
    }
}

/// The compact overview keeps the prompt editable. Each row opens the original
/// section on the same draft, including its validation and advanced controls.
struct CompactWorkForm: View {
    @Bindable var state: WorkFormState
    let editor: PromptEditorController
    let narrow: Bool

    var body: some View {
        Section {
            row(.when, title: "When", icon: state.draft.when.systemImage, value: state.compactWhen)
            row(.where, title: "Where", icon: state.isLocal ? "laptopcomputer" : "server.rack", value: state.compactWhere)
            row(.who, title: "Who", icon: state.isTerminal ? "terminal" : "cpu", value: state.compactWho)
            if state.takesPodAccess {
                row(.access, title: "Access", icon: "key", value: state.compactAccess)
            }
        }

        if state.asksForPrompt { WhatSection(state: state, editor: editor, compact: true) }

        Section {
            row(.then, title: "Then", icon: "arrow.turn.down.right", value: state.compactThen)
            row(.name, title: "Name & more", icon: "pencil", value: state.summaryName)
        }
    }

    private func row(_ anchor: WorkFormAnchor, title: String, icon: String, value: String) -> some View {
        NavigationLink(value: anchor) {
            LabeledContent {
                Text(value).font(.subheadline).foregroundStyle(.secondary)
            } label: {
                Label(title, systemImage: icon)
            }
        }
        // On smaller phones reclaim padding while keeping a 44 pt tap target.
        .listRowInsets(narrow ? EdgeInsets(top: Spacing.xs, leading: Spacing.m, bottom: Spacing.xs, trailing: Spacing.m) : nil)
        .accessibilityLabel(title)
        .accessibilityValue(value)
    }
}

struct CompactWorkDetail: View {
    @Bindable var state: WorkFormState
    let anchor: WorkFormAnchor
    let editor: PromptEditorController

    var body: some View {
        Form {
            switch anchor {
            case .when: WhenSection(state: state)
            case .where: WhereSection(state: state)
            case .who: WhoSection(state: state)
            case .access: AccessSection(state: state)
            case .then: ThenSection(state: state)
            case .name: NameSection(state: state)
            case .prompt: WhatSection(state: state, editor: editor)
            }
        }
        .navigationTitle("New work")
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .tint(AppTheme.accent)
    }
}
