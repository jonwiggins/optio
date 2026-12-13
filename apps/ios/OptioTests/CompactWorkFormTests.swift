import XCTest
@testable import Optio

final class CompactWorkFormTests: XCTestCase {
    func testLayoutIsStandardUntilSelectedForThisAccountAndServer() throws {
        let suite = "optio.layout.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = try XCTUnwrap(WorkFormLayout.preferenceKey(serverID: "prod", userID: "a"))
        XCTAssertEqual(WorkFormLayout.saved(for: key, defaults: defaults), .standard)
        defaults.set("compact", forKey: key)
        XCTAssertEqual(WorkFormLayout.saved(for: key, defaults: defaults), .compact)
        for other in [
            WorkFormLayout.preferenceKey(serverID: "prod", userID: "b"),
            WorkFormLayout.preferenceKey(serverID: "dev", userID: "a"),
            WorkFormLayout.preferenceKey(serverID: nil, userID: "a"),
            WorkFormLayout.preferenceKey(serverID: "prod", userID: nil),
        ] {
            XCTAssertEqual(WorkFormLayout.saved(for: other, defaults: defaults), .standard)
        }
        defaults.set("unknown", forKey: key)
        XCTAssertEqual(WorkFormLayout.saved(for: key, defaults: defaults), .standard)
    }

    @MainActor
    func testScheduleAndAccessSummariesUseTheDraftWithoutDisclosingSecretNames() {
        let state = WorkFormState(api: APIClient())
        state.applyPreset("schedule")
        XCTAssertEqual(state.compactWhen, "Daily 09:00 UTC")
        state.edit { $0.trigger.cronExpression = "15 14 1 * *" }
        XCTAssertEqual(state.compactWhen, "15 14 1 * * UTC")
        state.setOwner(.me)
        state.addSecret("RELEASE_TOKEN")
        XCTAssertEqual(state.compactAccess, "Private · 1 secret")
        XCTAssertEqual(state.compactThen, "Exit when done")
    }

    @MainActor
    func testCompactOverviewKeepsTheSelectedCredentialAndTrigger() {
        let state = WorkFormState(api: APIClient())
        state.applyPreset("schedule")
        let account = AgentCredential(
            id: "secret:11111111-1111-1111-1111-111111111111", kind: .secret, method: .apiKey,
            label: "Personal account", secretName: "ANTHROPIC_API_KEY", owner: .me, ownerUserId: "a", default: false
        )
        state.credentials = [account]
        state.setCredential(account)
        let draft = state.draft
        XCTAssertEqual(state.compactWho, "Claude Code · Personal account")
        XCTAssertEqual(state.compactAccess, "Private")
        XCTAssertEqual(state.compactWhen, "Daily 09:00 UTC")
        XCTAssertEqual(state.draft, draft)
        XCTAssertEqual(WorkForm.credentialId(state.draft), account.id)
    }

    @MainActor
    func testLateRepoDefaultsOnlyFillUntouchedChoices() throws {
        let repo = try XCTUnwrap(SessionFormRepo([
            "id": .string("store"), "repoUrl": .string("https://github.com/acme/store"),
            "defaultBranch": .string("develop"), "defaultAgentType": .string("codex"),
        ]))
        let fresh = WorkFormState(api: APIClient())
        fresh.edit { $0.prompt = "Check the release" }
        fresh.applyRepos([repo])
        XCTAssertEqual(fresh.draft.runtime, "codex")
        XCTAssertEqual(fresh.draft.repoBranch, "develop")
        XCTAssertEqual(fresh.draft.prompt, "Check the release")

        let edited = WorkFormState(api: APIClient())
        edited.edit { $0.repoBranch = "release" }
        edited.setRuntime("gemini")
        edited.applyRepos([repo])
        XCTAssertEqual(edited.draft.repoId, repo.id)
        XCTAssertEqual(edited.draft.repoBranch, "release")
        XCTAssertEqual(edited.draft.runtime, "gemini")
    }

    @MainActor
    func testRepoListArrivingDuringLocalWorkSetsTheBranchWhenReturningToAPod() throws {
        let repo = try XCTUnwrap(SessionFormRepo([
            "id": .string("store"), "repoUrl": .string("https://github.com/acme/store"),
            "defaultBranch": .string("develop"), "defaultAgentType": .string("codex"),
        ]))
        for preset in ["pr", "assign", nil] {
            let state = WorkFormState(api: APIClient())
            state.applyPreset("chat")
            state.setRuntime("gemini")
            state.applyRepos([repo])
            XCTAssertTrue(state.isLocal)
            XCTAssertEqual(state.draft.repoBranch, "main", "Local keeps its own base branch")
            if let preset { state.applyPreset(preset) } else { state.setWhere(.cluster) }
            state.edit { $0.prompt = "Check the release" }
            let body = WorkForm.specFor(state.draft, repoUrl: state.effectiveRepoUrl, name: "Check")
            XCTAssertEqual(body["where"]?.objectValue?["repoBranch"], .string("develop"), preset ?? "Where")
            XCTAssertEqual(body["who"]?.objectValue?["runtime"], .string("gemini"))
        }

        let edited = WorkFormState(api: APIClient())
        edited.applyPreset("chat")
        edited.setWithRepo(true)
        edited.edit { $0.repoBranch = "release" }
        edited.applyRepos([repo])
        XCTAssertEqual(edited.draft.repoBranch, "release")
        edited.setWhere(.cluster)
        XCTAssertEqual(edited.draft.repoBranch, "release")
    }

    @MainActor
    func testPickingTheRuntimeBeforeOrAfterReposLoadAppliesTheSameOptionPrecedence() throws {
        let settings = WorkFormDefaults(agentOptions: ["gemini": [
            "geminiApprovalMode": .string("yolo"), "geminiModel": .string("saved-model"),
        ]])
        for configured in [true, false] {
            let repo = try XCTUnwrap(SessionFormRepo([
                "id": .string("store"), "repoUrl": .string("https://github.com/acme/store"),
                "defaultAgentType": .string("codex"),
                "geminiApprovalMode": .string(configured ? "default" : "yolo"),
            ]))
            let early = WorkFormState(api: APIClient())
            early.applySavedDefaults(settings)
            early.setRuntime("gemini")
            early.applyRepos([repo])
            let late = WorkFormState(api: APIClient())
            late.applySavedDefaults(settings)
            late.applyRepos([repo])
            late.setRuntime("gemini")
            XCTAssertEqual(early.draft.runtime, "gemini")
            XCTAssertEqual(early.draft.agentOptions, late.draft.agentOptions)
            XCTAssertEqual(early.draft.agentOptions["geminiApprovalMode"], .string(configured ? "default" : "yolo"))
            if !configured { XCTAssertEqual(early.draft.agentOptions["geminiModel"], .string("saved-model")) }

            let edited = WorkFormState(api: APIClient())
            edited.applySavedDefaults(settings)
            edited.setRuntime("gemini")
            edited.setOption("geminiApprovalMode", .string("auto_edit"))
            edited.applyRepos([repo])
            XCTAssertEqual(edited.draft.agentOptions["geminiApprovalMode"], .string("auto_edit"))
        }
    }

    @MainActor
    func testCompactSummaryShowsEffectiveMergePolicyAndSelectedBranch() throws {
        let state = WorkFormState(api: APIClient())
        state.applyPreset("assign")
        XCTAssertEqual(state.compactThen, "Work until merged · Auto-merge")
        let repo = try XCTUnwrap(SessionFormRepo([
            "id": .string("store"), "repoUrl": .string("https://github.com/acme/store"),
            "fullName": .string("acme/store"), "cautiousMode": .bool(true),
        ]))
        state.repos = [repo]
        state.edit { draft in
            draft.repoId = repo.id
            draft.repoUrl = repo.repoUrl
            draft.repoBranch = "release"
        }
        XCTAssertEqual(state.compactWhere, "acme/store · release")
        XCTAssertEqual(state.compactThen, "Work until merged · Manual merge")
    }
}
