import SwiftUI

/// One pane of the wide workspace: a detail screen in a stack of its own, so
/// what it pushes (a job's run, an agent's turn) stays inside the pane.
struct WorkspacePaneView: View {
    let pane: WorkspaceModel.Pane
    let workspace: WorkspaceModel
    /// Another pane is showing beside this one.
    let paired: Bool
    var narrow = false
    /// The list is put away and this is the first pane: it carries the way back.
    let showsListToggle: Bool

    private var focused: Bool { workspace.focused?.id == pane.id }

    var body: some View {
        NavigationStack {
            WorkDestinationView(destination: pane.destination, compose: pane.compose)
                .workDestinations()
                .toolbar {
                    if showsListToggle {
                        ToolbarItem(placement: .topBarLeading) {
                            Button { workspace.listShown = true } label: { Label("Show list", systemImage: "sidebar.left") }
                                .accessibilityIdentifier("workspace-show-list")
                        }
                    }
                    ToolbarItem(placement: .topBarLeading) {
                        Button { workspace.close(pane.id) } label: { Label("Close", systemImage: "xmark") }
                            .accessibilityIdentifier("workspace-close-pane")
                    }
                }
        }
        .environment(\.workspacePane, WorkspacePaneContext(id: pane.id, focused: focused, paired: paired, narrow: narrow) { [workspace] in
            workspace.close(pane.id)
        })
        // Which of two panes the next row goes to: the one last touched.
        .overlay(alignment: .top) {
            if paired {
                AppTheme.accent
                    .frame(height: 2)
                    .opacity(focused ? 1 : 0)
                    .animation(.snappy(duration: 0.2), value: focused)
                    .accessibilityHidden(true)
                    .ignoresSafeArea(edges: .horizontal)
            }
        }
        .simultaneousGesture(TapGesture().onEnded { workspace.focus(pane.id) })
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workspace-pane")
    }
}

/// The space beside the list before anything is open.
struct WorkspacePlaceholder: View {
    var body: some View {
        ContentUnavailableView {
            Label("Pick something to open", systemImage: "rectangle.split.2x1")
        } description: {
            Text("It opens here, beside the list. Open a second one next to it with the split button on its row.")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Surface.page)
        .accessibilityIdentifier("workspace-placeholder")
    }
}
