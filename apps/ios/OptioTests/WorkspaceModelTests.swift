import XCTest
@testable import Optio

/// The Work tab's one state, whatever the screen's shape: what a tap opens,
/// what "open beside" does, and the columns each width gets.
@MainActor
final class WorkspaceModelTests: XCTestCase {
    private let a = WorkDestination.localTerminal("a")
    private let b = WorkDestination.localTerminal("b")
    private let c = WorkDestination.task("c")

    func testATapReplacesTheFocusedPane() {
        let model = WorkspaceModel()
        model.open(a)
        XCTAssertEqual(model.panes.map(\.destination), [a])
        model.open(b)
        XCTAssertEqual(model.panes.map(\.destination), [b], "one pane: a tap swaps what it shows")
        XCTAssertEqual(model.focused?.destination, b)
    }

    func testOpenBesideAddsASecondPaneThenReplacesTheOther() {
        let model = WorkspaceModel()
        model.open(a)
        model.openBeside(b)
        XCTAssertEqual(model.panes.map(\.destination), [a, b])
        XCTAssertEqual(model.focused?.destination, b)
        model.openBeside(c)
        XCTAssertEqual(model.panes.map(\.destination), [c, b], "two is the most: the unfocused one makes way")
        XCTAssertEqual(model.focused?.destination, c)
    }

    func testOpeningWhatIsAlreadyOpenOnlyFocusesIt() {
        let model = WorkspaceModel()
        model.open(a)
        model.openBeside(b)
        let ids = model.panes.map(\.id)
        model.open(a)
        XCTAssertEqual(model.panes.map(\.id), ids, "the pane (its scroll position, its sockets) is kept")
        XCTAssertEqual(model.focused?.destination, a)
        model.openBeside(b)
        XCTAssertEqual(model.panes.map(\.id), ids)
        XCTAssertEqual(model.focused?.destination, b)
    }

    func testAReplyLinkReopensThePaneWithTheComposerUp() {
        let model = WorkspaceModel()
        model.open(a)
        let before = model.panes[0].id
        model.open(a, compose: true)
        XCTAssertTrue(model.panes[0].compose)
        XCTAssertNotEqual(model.panes[0].id, before, "a new pane identity is what raises the keyboard")
    }

    func testClosingFocusesWhatIsLeftAndBringsTheListBack() {
        let model = WorkspaceModel()
        model.open(a)
        model.openBeside(b)
        model.listShown = false
        model.close(model.panes[1].id)
        XCTAssertEqual(model.focused?.destination, a)
        XCTAssertFalse(model.listShown, "one pane left: it keeps the whole width until asked")
        model.close(model.panes[0].id)
        XCTAssertTrue(model.panes.isEmpty)
        XCTAssertTrue(model.listShown, "nothing open: the list is all there is")
    }

    // MARK: Columns

    /// An open iPhone Duo upright: about 669pt. Two columns, always halves, so
    /// the seam is the fold.
    func testTwoColumnsAreEqualHalves() {
        let model = WorkspaceModel()
        var layout = model.layout(width: 669)
        XCTAssertEqual(layout.list, 334.5)
        XCTAssertTrue(layout.placeholder)

        model.open(a)
        layout = model.layout(width: 669)
        XCTAssertEqual(layout.list, 334.5)
        XCTAssertEqual(layout.panes, [0])
        XCTAssertEqual(layout.paneWidth, 334.5)

        model.openBeside(b)
        layout = model.layout(width: 669)
        XCTAssertEqual(layout.panes, [1], "with the list out there is room for one pane: the focused one")

        model.listShown = false
        layout = model.layout(width: 669)
        XCTAssertNil(layout.list)
        XCTAssertEqual(layout.panes, [0, 1])
        XCTAssertEqual(layout.paneWidth, 334.5)
    }

    /// The same Duo on its side (about 951pt) is still two columns: wider halves.
    func testDuoOnItsSideIsStillHalves() {
        let model = WorkspaceModel()
        model.open(a)
        model.openBeside(b)
        model.listShown = false
        let layout = model.layout(width: 951)
        XCTAssertEqual(layout.panes, [0, 1])
        XCTAssertEqual(layout.paneWidth, 475.5)
    }

    func testAWideScreenKeepsTheListBesideBothPanes() {
        let model = WorkspaceModel()
        model.open(a)
        model.openBeside(b)
        let layout = model.layout(width: 1194)
        XCTAssertEqual(layout.list ?? 0, 358.2, accuracy: 0.01)
        XCTAssertEqual(layout.panes, [0, 1])
        XCTAssertEqual(layout.paneWidth, (1194 - 358.2) / 2, accuracy: 0.01)
        model.listShown = false
        XCTAssertEqual(model.layout(width: 1194).paneWidth, 597)
    }

    func testASinglePaneTakesTheWidthTheListLeaves() {
        let model = WorkspaceModel()
        model.open(a)
        model.listShown = false
        XCTAssertEqual(model.layout(width: 669).paneWidth, 669)
        XCTAssertEqual(model.layout(width: 1194).paneWidth, 1194)
    }

    func testNoColumnIsNarrowerThanAPhone() {
        XCTAssertTrue(WorkspaceModel().fitsTwoPanes(width: 669))
        XCTAssertFalse(WorkspaceModel().fitsTwoPanes(width: 600))
        for width in stride(from: CGFloat(636), through: 1400, by: 7) {
            let model = WorkspaceModel()
            model.open(a)
            model.openBeside(b)
            for shown in [true, false] {
                model.listShown = shown
                let layout = model.layout(width: width)
                XCTAssertGreaterThanOrEqual(layout.paneWidth, 300, "\(width) \(shown)")
                XCTAssertEqual((layout.list ?? 0) + layout.paneWidth * CGFloat(layout.panes.count), width, accuracy: 0.01, "columns fill the width")
            }
        }
    }

    // MARK: Restoring

    func testWhatWasOpenComesBack() {
        let model = WorkspaceModel()
        XCTAssertEqual(model.stored, "", "nothing open is nothing to restore")
        model.open(a)
        model.openBeside(c)
        model.listShown = false
        let stored = model.stored

        let restored = WorkspaceModel()
        restored.restore(stored)
        XCTAssertEqual(restored.panes.map(\.destination), [a, c])
        XCTAssertEqual(restored.focused?.destination, c)
        XCTAssertFalse(restored.listShown)

        restored.restore(WorkspaceModel().stored)
        XCTAssertEqual(restored.panes.count, 2, "restoring never replaces what is already open")
        let fresh = WorkspaceModel()
        fresh.restore("not json")
        XCTAssertTrue(fresh.panes.isEmpty)
    }

    func testStatTilesFillARowWhenThereIsRoom() {
        // A phone: five tiles in pairs. An open Duo or an iPad: one row of five.
        XCTAssertEqual(StatStrip.columns(count: 5, width: 370, accessibilitySize: false), 2)
        XCTAssertEqual(StatStrip.columns(count: 5, width: 637, accessibilitySize: false), 5)
        // Half an open Duo (the list beside a pane) is a phone's width again.
        XCTAssertEqual(StatStrip.columns(count: 5, width: 302, accessibilitySize: false), 2)
        XCTAssertEqual(StatStrip.columns(count: 3, width: 302, accessibilitySize: false), 3)
        XCTAssertEqual(StatStrip.columns(count: 5, width: 900, accessibilitySize: true), 1)
    }

    func testSlimRowsSayHowLongAgoInAFewCharacters() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func age(_ seconds: TimeInterval) -> String { WorkRowCompactView.age(since: now.addingTimeInterval(-seconds), now: now) }
        XCTAssertEqual(age(5), "now")
        XCTAssertEqual(age(4 * 60 + 30), "4m")
        XCTAssertEqual(age(2 * 3600 + 5), "2h")
        XCTAssertEqual(age(3 * 86_400), "3d")
        XCTAssertEqual(age(35 * 86_400), "5w")
        XCTAssertEqual(age(-30), "now", "a clock a little ahead of the server's is not the future")
    }

    func testPendingDetailsMapToDestinations() {
        XCTAssertEqual(AppRouter.PendingDetail(kind: .local, id: "x", compose: true).destination, .localTerminal("x"))
        XCTAssertEqual(AppRouter.PendingDetail(kind: .task, id: "x").destination, .task("x"))
        XCTAssertEqual(AppRouter.PendingDetail(kind: .agent, id: "x").destination, .agent("x"))
        XCTAssertEqual(AppRouter.PendingDetail(kind: .session, id: "x").destination, .podSession("x"))
    }
}
