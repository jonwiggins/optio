import Foundation
import Observation
import SwiftUI

/// What is open in the Work tab, whatever the screen's shape. On a narrow
/// screen (a closed iPhone Duo, any other iPhone) the focused pane is the
/// detail pushed on the stack; on a wide one (an open Duo, an iPad) up to two
/// panes sit side by side next to the list. It is one model so that folding
/// and unfolding moves nothing: the same session stays open, the same draft
/// stays typed.
@MainActor
@Observable
final class WorkspaceModel {
    struct Pane: Identifiable, Hashable, Codable {
        var id = UUID()
        var destination: WorkDestination
        /// Raise the composer once the detail has loaded (a "Reply…" deep link).
        var compose = false

        private enum CodingKeys: String, CodingKey { case id, destination }
    }

    static let maxPanes = 2

    private(set) var panes: [Pane] = []
    /// The pane the next row tap replaces, and the one a narrow screen shows.
    private(set) var focusedId: UUID?
    /// The list beside the panes. With room for only two columns, opening a
    /// second pane puts the list away so both get a half.
    var listShown = true

    var focused: Pane? { panes.first { $0.id == focusedId } ?? panes.first }

    func isOpen(_ destination: WorkDestination) -> Bool { panes.contains { $0.destination == destination } }

    /// A row was tapped: show it in the focused pane (or focus the pane that
    /// already has it).
    func open(_ destination: WorkDestination, compose: Bool = false) {
        if let existing = panes.firstIndex(where: { $0.destination == destination }) {
            if compose { panes[existing] = Pane(destination: destination, compose: true) }
            focusedId = panes[existing].id
            return
        }
        let pane = Pane(destination: destination, compose: compose)
        if let index = panes.firstIndex(where: { $0.id == focusedId }) ?? panes.indices.last {
            panes[index] = pane
        } else {
            panes.append(pane)
        }
        focusedId = pane.id
    }

    /// "Open beside": a second pane next to the one that's there. With two
    /// already open, it replaces the one that isn't focused.
    func openBeside(_ destination: WorkDestination) {
        if let existing = panes.first(where: { $0.destination == destination }) {
            focusedId = existing.id
            return
        }
        let pane = Pane(destination: destination)
        if panes.count < Self.maxPanes {
            panes.append(pane)
        } else if let index = panes.firstIndex(where: { $0.id != focusedId }) {
            panes[index] = pane
        }
        focusedId = pane.id
    }

    func close(_ id: UUID) {
        panes.removeAll { $0.id == id }
        if focusedId == id { focusedId = panes.last?.id }
        if panes.isEmpty { listShown = true }
    }

    func closeAll() {
        panes.removeAll()
        focusedId = nil
        listShown = true
    }

    func focus(_ id: UUID) {
        if focusedId != id, panes.contains(where: { $0.id == id }) { focusedId = id }
    }

    /// Swap the two panes' sides.
    func swap() {
        guard panes.count == 2 else { return }
        panes.swapAt(0, 1)
    }

    // MARK: Layout

    /// The columns a width has room for, and what goes in them.
    struct Layout: Equatable {
        /// Width of the list column; nil when it is put away.
        var list: CGFloat?
        /// The panes shown, left to right (indices into `panes`), and each one's width.
        var panes: [Int]
        var paneWidth: CGFloat
        /// Nothing is open: the space beside the list says so.
        var placeholder: Bool
    }

    /// The narrowest a column may be: an iPhone SE's width, less a hair for the dividers.
    static let minColumn: CGFloat = 318
    /// From here on there is room for the list and two panes at once.
    static let threeColumns: CGFloat = 1020

    /// Columns for `width`. Two columns are equal halves — an even split, so on
    /// an open Duo the seam between them is the fold. Three keep the list at a
    /// fixed width and share the rest between the panes.
    func layout(width: CGFloat) -> Layout {
        let focusedIndex = panes.firstIndex { $0.id == focusedId } ?? (panes.isEmpty ? nil : 0)
        let rail = min(360, width * 0.3)
        guard let focusedIndex else {
            // Nothing open: the list where it will be once something is.
            let list = width >= Self.threeColumns ? rail : width / 2
            return Layout(list: list, panes: [], paneWidth: width - list, placeholder: true)
        }
        if width >= Self.threeColumns {
            let list: CGFloat? = listShown ? rail : nil
            let shown = Array(panes.indices)
            return Layout(list: list, panes: shown, paneWidth: (width - (list ?? 0)) / CGFloat(shown.count), placeholder: false)
        }
        // Two columns: the list and the focused pane, or both panes.
        if listShown || panes.count == 1 {
            let list: CGFloat? = listShown ? width / 2 : nil
            return Layout(list: list, panes: [focusedIndex], paneWidth: width - (list ?? 0), placeholder: false)
        }
        return Layout(list: nil, panes: Array(panes.indices), paneWidth: width / 2, placeholder: false)
    }

    /// Whether a second pane would be visible beside the first at this width.
    func fitsTwoPanes(width: CGFloat) -> Bool { width >= Self.minColumn * 2 }

    // MARK: Restoring

    /// The open panes, for scene storage: a scene that comes back (the app was
    /// purged in the background, a second window) reopens what it had.
    var stored: String {
        guard !panes.isEmpty, let data = try? JSONEncoder().encode(Stored(panes: panes, focused: focusedId, listShown: listShown)) else { return "" }
        return String(decoding: data, as: UTF8.self)
    }

    func restore(_ stored: String) {
        guard panes.isEmpty, !stored.isEmpty, let value = try? JSONDecoder().decode(Stored.self, from: Data(stored.utf8)) else { return }
        panes = Array(value.panes.prefix(Self.maxPanes))
        focusedId = value.focused.flatMap { id in panes.contains { $0.id == id } ? id : nil } ?? panes.last?.id
        listShown = value.listShown || panes.isEmpty
    }

    private struct Stored: Codable {
        var panes: [Pane]
        var focused: UUID?
        var listShown: Bool
    }
}

/// What a detail screen needs to know when it is a pane of the wide workspace
/// rather than a screen pushed on a stack.
struct WorkspacePaneContext {
    let id: UUID
    /// Two panes are showing: this one says which it is by its focus mark.
    let focused: Bool
    let paired: Bool
    /// The pane is about a phone's width or less (half an open Duo, a third of
    /// an iPad): its bar keeps the title and one menu, the rest goes in the menu.
    var narrow = false
    /// Closes this pane: what a detail screen does where, pushed on a stack,
    /// it would dismiss itself (its subject was deleted).
    let close: @MainActor () -> Void
}

extension View {
    /// Leaves a detail screen: pops it off its stack, or closes its pane.
    @MainActor
    func leaveDetail(_ pane: WorkspacePaneContext?, _ dismiss: DismissAction) {
        if let pane { pane.close() } else { dismiss() }
    }
}

extension EnvironmentValues {
    /// Non-nil inside a pane of the wide Work workspace.
    @Entry var workspacePane: WorkspacePaneContext?
}
