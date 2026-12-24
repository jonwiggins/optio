# Optio for iOS

Native SwiftUI client for the full Optio experience, built around one noun:
**Work**. The tabs mirror the web sidebar — **Overview**; **Work** (All ·
Reviews · Inbox · Message board); **Optio Agent**; **Library** (Prompts · Repos · Machines · Connections);
**More** (Insights, Admin, Settings, Account). Insights includes Analytics, Costs,
Activity and Cluster. The Work screen merges every kind of work — PR tasks, jobs,
scheduled blueprints, Local automations and terminals, pod sessions, persistent
agents — into one list (`Features/Work/Feed/WorkFeed.swift`, a port of the
web's `lib/work-feed.ts`) with Active / Recurring / Agents / History / All
views; rows open the per-kind detail screens (there are no per-kind lists, on
web or here). Local Automations are edited under Library › Machines.

**Work → Message board** opens signed conversations, topics, membership and session access.
[Configure the board](../../docs/motepost.md) to enroll your profile or an agent.
Open a post to follow its thread. On wider screens the thread opens beside the feed.
When posting as yourself, type **@** to choose an agent with access to the channel.
Sending the mention wakes that agent. Replies update as you read.
Choose channel permissions in **New work → Where → Message board** for interactive pod agents.

**New work** opens the native creation form. Switch between **Standard** (the
default) and **Compact** at the top, even midway through a draft. The app
remembers your choice on this device for each account and server.

- In Standard, scroll through When, Where, Who, Access, What, Then and Name.
- In Compact, edit the prompt directly and tap a row to change its settings.
  Tap the stack icon at the top for examples. **Name & more** includes the run
  name, dependencies and other advanced options when they apply.

Both layouts use the same form and submission flow under `Features/Work/Feed/New/`.
Tap a missing item in the summary to go directly to it.

Connect to your own Optio API over HTTPS, your local network, or Tailscale. With
Tailscale, the phone and server join the same tailnet and the app uses the
server's MagicDNS address.

## Prerequisites

- Xcode 27+ with the Metal toolchain (`xcodebuild -downloadComponent MetalToolchain`).
  **Build releases with Xcode 27.1 or later**: the SDK an app is built with decides how
  it is shown on an open iPhone Duo (see [Wide screens](#wide-screens-an-open-iphone-duo-ipad))
- `brew install xcodegen` — the `.xcodeproj` is generated from `project.yml` and not committed
- Node toolchain from the monorepo root (`pnpm install`) for type generation

## Workflow

```bash
make generate   # xcodegen → Optio.xcodeproj
make build      # simulator build (default: iPhone 17 Pro; override with SIM="iPhone 17e")
make test       # unit tests
make run        # boot simulator, install, launch
make types      # regenerate Optio/Generated/SharedTypes.swift from packages/shared
```

Open `Optio.xcodeproj` in Xcode for day-to-day work. Re-run `make generate`
after adding or moving source files (XcodeGen globs the `Optio/` tree, so new
files inside existing folders are picked up automatically on regeneration).

UI tests against a dev-bypass API can launch DEBUG builds with
`--optio-ui-test-server=http://127.0.0.1:4968`. This uses only the `dev` token and
a port-specific fixture name; assistant settings tests verify that identity before
writing. It avoids Xcode 27 dropping launch environment values and silently using a
cached server. The argument is unavailable in Release builds.

## Shared protocol

`Optio/Generated/SharedTypes.swift` is emitted by `packages/shared/scripts/gen-swift.ts`
from the TypeScript types in `packages/shared/src/types/`. Never edit it by hand;
change the TypeScript and run `make types`. String enums gain an `.unknown`
fallback so a server that adds a state never crashes an older app.

Response envelopes that only exist in route handlers (e.g. `{ tasks, total }`)
are declared beside the feature that uses them, as `extension APIClient` methods.

## Signing in

Enter the server's address and the app offers the sign-in methods that server has
turned on: Google, GitHub, GitLab, OpenID Connect and the rest open in the system's
browser sheet, LDAP asks for a username and password, and an API key (Settings → API
keys in the web UI) always works. A server with sign-in disabled just connects.

Browser sign-in is the PKCE flow `optio login` uses (`POST /api/auth/cli/start`,
`/api/auth/cli/token`), ending at `optio://auth/callback`. Either way the app keeps a
personal key (`optio_pat_*`) in the Keychain, named after the device and revocable
under Settings → API keys, and sends it as a bearer header on HTTP and in the
`Sec-WebSocket-Protocol` slot on WebSockets.

Google and others only return to HTTPS or `localhost`. When the server's registered
callback is a `localhost` address, the app listens on that port on the phone's
loopback interface while the sheet is open and hands the callback to the real server
(`CallbackRelay`), so a server on your own Mac needs no extra setup. This needs a
port of 1024 or higher.

Server URL examples:

- Tailscale, API port-forwarded on the laptop: `http://laptop.tailnet.ts.net:30400`
- Tailscale Serve with TLS in front of the API: `https://laptop.tailnet.ts.net`

HTTPS is the default when no scheme is entered. Plain HTTP remains supported for
user-managed LAN and tailnet servers (`NSAllowsArbitraryLoads` in both targets
in `project.yml`). Do not add `NSAllowsLocalNetworking` alongside it: on current
iOS that key overrides the arbitrary-load exception and blocks named HTTP
servers. Local-network permission is separate; the app explains why it needs
access in `NSLocalNetworkUsageDescription`.

## TestFlight releases

See [RELEASING.md](RELEASING.md) for signing, archive/export/upload commands,
privacy declarations, internal testing, and physical-device checks. The main
Optio container release does not publish the iOS app.

## Optio Agent

**Optio Agent** has its own tab, also reached from Overview, Work and More.
Start independent sessions with the compose button. On iPhone, All sessions opens
an inline searchable directory; on iPad, the directory stays beside the conversation.
Each card shows its latest message and working, queued, unread, or approval state.
The header stays compact regardless of session count. Session details contains
rename, clear, end, reconnect, and native agent settings. Ending retains history
and created work, and removes the session on other devices too.

`OptioAssistantWorkspace` owns one model and WebSocket per session. Switching
sessions preserves each draft and keeps every conversation connected while the
agent tab is visible. Backgrounding or leaving the tab disconnects observers only;
server work continues. Returning refreshes saved history, queues, and pending
approvals without replaying actions. The session list reconciles every 15 seconds
and on pull-to-refresh. Older servers without `/api/optio/sessions` retain their
single default conversation, with an explanation for unavailable session controls.
Server/account changes recreate the workspace, keeping their conversations separate.

Messages use the shared native Markdown renderer, including horizontally scrollable
tables within the transcript. Scrolling back pauses following; Latest returns to
new output. Dictate with the system keyboard into the editable draft, then Send.
Messages submitted during a turn join a cancellable queue and clear the draft only
on acknowledgement. Approve / Decline controls include every proposed work setting.
Clear and end remain disabled during work, unacknowledged sends, queued messages,
and pending approvals; destructive actions require confirmation. Viewers see a
member-access explanation. Native settings support all six harnesses, model catalogs,
and runtime options with admin-only saving. Tool allowlists remain editable on web.

## Local sessions on the phone

A Local (on-your-machine) session opens on its **Chat** — the agent's
conversation distilled by the daemon, reflowed for the phone, with a composer
that writes your message plus Enter to the PTY — whenever one exists, live or
finished; a plain shell falls back to the **Terminal** (SwiftTerm). One button in
the navigation bar flips between them (`Features/Live/Local/SessionView.swift`).

A session screen has no header block: the conversation gets the screen. The
navigation bar carries the identity (runtime mark with its state dot, title,
status and place), and tapping it opens **Details**: the full path, usage,
facts, linked PRs and tickets, the command (`Core/UI/SessionChrome.swift`,
`sessionChrome(_:)`). A one-line notice appears under the bar only for what
can't wait (an error, an offline machine, a queued start). On a phone the tab
bar is hidden while a session is open. Pod sessions use the same chrome; their
pull requests are in the More menu and the details sheet.

The transcript (`Core/UI/AgentLogView.swift`) lays out eagerly, a window of the
latest 120 blocks with "Show earlier messages" above it, so a fling never
outruns layout and comes to rest on blank space. It stays at the end through
new output, the keyboard, a rotation and a fold; a reader who scrolled up stays
where they were, by the same fraction of the conversation when the width
changes, and by the same row when earlier messages load above. Replies render
block Markdown: headings, lists, quotes, tables, and code blocks that scroll
sideways with a copy button (`Core/UI/ChatMarkdown.swift`). The composer is a
dock at the bottom safe-area edge; while it has focus a **Hide keyboard** button
sits beside it, and dragging the conversation down puts the keyboard away too.
Drafts are kept per conversation (`ChatDrafts`). The field clears on Send so
you can start the next message right away. If delivery fails, `ComposerDraft`
restores the original above anything you typed in the meantime.

Work-session chat shows an outgoing message immediately, with Sending, Sent,
or an unconfirmed-delivery label. Local sends use the acknowledged input route;
the pending bubble disappears when the machine's transcript contains the message.
An uncertain send stays visible and is never automatically retried. The footer
distinguishes active work, waiting for input, reconnecting, and a finished session.
Pod chat also restores history on reconnect and joins streamed text into replies.
Both follow new output only while you're at the bottom; sending jumps to your
new message. Return inserts a newline, and the send button submits the draft.

One PTY, one grid, sized for the screen in use (the server decides:
`apps/api/src/services/local-grid.ts`). The Terminal face coming on screen, with
the app in front, fits the session to the phone, unless another screen showing
it was used in the last minute (a laptop you're working at). Then it renders
that grid shrunk to fit ("Sized for another device"), and focusing the
terminal, a key from the extra-keys bar, or "Use this screen" takes the grid
for the phone (`TerminalSizing.swift`, `LocalTerminalHostView.swift`; ports of
the web's `sizing.ts` / `stream-policy.ts`). SwiftTerm does not reflow, so the
stream holds replayed bytes until the `size` frame lands.

## Multiple servers

The phone can be paired with several Optio instances at once (two laptops, a
laptop and a cluster, …). Each is a `ServerProfile` (`Shared/ServerRegistry.swift`)
with a name, colour, URL and optional workspace override; profiles live in the App
Group defaults and each token in the shared keychain group under `token.<id>`, so
the widget extension sees the same list.

- **Switching.** Every hub has a server chip in the leading toolbar slot
  (`ServerSwitcherMenu`); the Overview also shows an `ActiveServerCard` and an
  "Other servers" section with live counts fetched straight from each server.
  Switching re-points the one `APIClient`/`EventHub` and bumps
  `SessionStore.generation`, which the tab shell is keyed on, so every screen
  restarts with fresh state for the new instance. `More › Servers` renames,
  recolours, forgets and adds servers; "Sign out" forgets the active one.
- **Widgets.** The Work widget shows all paired servers by default, with a coloured
  server dot on each row. Pick one in _Server_ to filter the list. Snapshots are
  cached per server, so one laptop going offline only flags its rows. The Start widget's
  targets use `<serverId>|local:<uuid>` or `<serverId>|job:<uuid>`. Legacy targets
  without a prefix run on the active server.
- **Deep links.** Any `optio://` link may carry `?server=<id>`; `MainTabView`
  switches first, stashes the link in `NotificationHandler`, and the rebuilt shell
  routes it. Widgets and Live Activity buttons always set it. APNs payloads carry no
  server, so `NotificationHandler` probes each paired server for the subject before
  routing a tap or running a banner action.
- **Live Activity.** One Watch merges every server (`NeedsYouSnapshot.loadAll`); items
  carry `serverId`/`serverName` and the island shows a `WatchServerTag` when more
  than one server is paired. Push tokens for the activity register with the active
  server only; the 30 s foreground poll and background refresh cover the others.
- **Push.** The device token registers with every paired server, and a forgotten
  server gets a `DELETE` with the credentials it was registered under.

Pre-multi-server installs are migrated on first launch from the old
`optio.serverURL` + `accessToken` keys into a single profile named after the host.

## Widgets, Live Activities and Apple Watch

Work widgets show one clear priority on small sizes, a count beside the active
sessions on medium sizes, and the full summary with more rows on large sizes.
Rows use the same runtime vectors as the app (`Shared/BrandMark.swift` and
`Shared/Brands.xcassets`), with brand colors only on full-color surfaces. The
system still controls widget margins, corners and tinted appearances. Start
keeps its existing confirmation and launch intents with explicit button states.

The Live Activity keeps session links and Reply, Later, Resume, Retry and Open PR.
On iOS 18 and later it supplies a separate `.small` activity family for the
Apple Watch Smart Stack: priority, session name, status, and one contextual
Later / Resume / Retry action. Stale cards show the update time and omit the
wrist action. This is the mirrored iPhone activity, not a standalone Watch app
or watch-face complication. Tapping retains the system handoff to iPhone.
iOS 17 uses the same phone layout without supplemental families.

On an iPhone Duo the Dynamic Island stands upright beside the camera
(`isDynamicIslandLimitedInWidth`, iOS 27). There each region keeps its number
whole by dropping what surrounds it: the compact sides show only the counts
(capped at "99+"), the expanded sides show a symbol over the number instead of
a number over a noun, rows stack their name over status and clock, and the
buttons stack. `IslandFit` in `WatchLiveActivity.swift` chooses the layout;
`islandNarrowOverride` forces it for the snapshot renders.

The **Usage limits** widget (`Widgets/UsageWidget.swift`, data in
`Shared/UsageSnapshot.swift`) shows the same numbers as the Overview's limits
panel: the worst window as a ring on small, every window as a meter on medium,
and a gauge or one line per provider on the Lock Screen. It reads the active
server every 15 minutes and keeps the last good numbers in the app group, so a
failed read shows them with their time rather than a blank. Tapping it opens
the Overview.

`WidgetSnapshots` renders every family, state and appearance, and checks Live
Activity and Watch heights at narrow widths and larger text settings:

```bash
xcodegen generate
xcodebuild test -project Optio.xcodeproj -scheme WidgetSnapshots \
  -destination 'platform=iOS Simulator,name=iPhone 17e' \
  -derivedDataPath build/DerivedData
bash scripts/test-glance-policy.sh
```

The test log prints the `optio-widget-shots` directory containing PNG contact
sheets. Preview the Work widget on the Home Screen in [small](Design/widgets/small-dark.png),
[medium](Design/widgets/medium-dark.png) and [large](Design/widgets/large-dark.png)
sizes, or see the [Lock Screen layouts](Design/widgets/rectangular.png).

The full `OptioTests` suite covers deep links, snoozing, activity state
and actions. A paired-device check is still needed for physical Watch delivery
and system rendering of tinted widgets.

## Driving the simulator from the CLI (DEBUG builds only)

`make run` installs and launches the app. Debug builds accept environment
variables (forwarded by simctl with the `SIMCTL_CHILD_` prefix) so you can skip
the sign-in form and open a specific section, e.g. for screenshots:

```bash
SIMCTL_CHILD_OPTIO_DEV_SERVER_URL=http://localhost:30400 \
SIMCTL_CHILD_OPTIO_DEV_TOKEN=dev \
SIMCTL_CHILD_OPTIO_DEV_SECTION=local \
  xcrun simctl launch booted dev.optio.ios
xcrun simctl io booted screenshot local.png
```

`OPTIO_DEV_SERVER_URL_2` / `OPTIO_DEV_TOKEN_2` (and `_3`, `_4`) pair additional
servers (ids `dev-server`, `dev-server_2`, …); `OPTIO_DEV_SERVER_NAME[_n]` names
them. Pointing `_2` at `http://127.0.0.1:30400` gives a second profile on the same
local API, enough to exercise the switcher and the sectioned widgets.
`OPTIO_DEV_OPEN_URL=optio://section/tasks?server=dev-server_2` delivers a deep link
two seconds after launch (without the "Open in Optio?" prompt `simctl openurl`
shows), which is how a server switch is driven from the CLI.

Pass the variables with `xcrun simctl launch --terminate-running-process …`: a
separate `simctl terminate` followed by `launch` drops the `SIMCTL_CHILD_`
environment, and the app then silently reuses whatever was paired last time.

Sections: assistant (or optio), sessions, reviews, inbox, prompts, repos, machines, connections,
analytics, costs, activity, cluster, more. The legacy names (tasks, jobs,
scheduled, agents, local, issues) still work and land on the matching Sessions
view (`optio://section/sessions?view=recurring` selects a view directly). With `OPTIO_AUTH_DISABLED=true` on
the server any token string works; a few user-scoped routes (workspaces, API
keys, notification preferences) return 401 in that mode because the synthetic
dev user has no session, which is expected.

## Layout

```
Optio/
  App/            entry point, root auth gate, tab shell, theme
  Core/Auth       Keychain + SessionStore (server URL, PAT, current user, workspace)
  Core/Networking APIClient (HTTP) and WebSocketClient (subprotocol auth, reconnect)
  Core/UI         shared components: StatusBadge, StatTile, ChipPicker, Loadable…
  Generated/      SharedTypes.swift (generated) + AnyCodable.swift
  Features/       one folder per screen group, each with its own APIClient extension
OptioTests/       XCTest unit tests
OptioUITests/     XCUITest suites; each skips unless its lab variables are set
```

## Errors, loading, and text that fits

Every error the app shows is worded in `Core/UI/ErrorText.swift`
(`ErrorText.present(_:what:)` → a title, a detail and a symbol), never by
`localizedDescription`. A **cancelled request is not an error**: `APIClient`
throws `CancellationError` for it, `ErrorText` returns nil, and `ErrorRow` /
`ErrorPage` / `errorToast` show nothing (it used to surface as a red
"cancelled" whenever a screen went away mid-request). Use `ErrorRow` for a
failure inside a list, `ErrorPage` when the whole screen could not load,
`error.userMessage` for a toast, and `ErrorText.message(error, doing:
"Couldn't save the secret")` for an action that failed.

The first screen of a launch is `ConnectingView` (`App/RootView.swift`), on the
same background colour as the launch screen (`LaunchBackground` in the asset
catalog), so the app appears in place.

Text should fit rather than end in an ellipsis at default text size: prefer
wrapping to a second line, or `ViewThatFits` with a shorter form, over
`lineLimit(1)`. The session title in the navigation bar picks the widest of
title + status · place, a shorter place, no place, and the title alone on two
lines; the rows of the list beside the workspace's panes (`WorkRowCompactView`)
wrap a long name, and keep the age and the split button in one fixed column so
a row's height does not change as panes open. Previews of arbitrary content (a
tool call's command, a message excerpt) may still be cut short.

## Wide screens: an open iPhone Duo, iPad

The Work tab is one workspace (`Features/Work/Workspace/`, `WorkHubView`). On a
narrow screen it is the list and the detail pushed over it. With room for two
columns (width ≥ 636pt and a regular size class: an open Duo, an iPad) it is
the list beside what is open:

- **Two columns** (under 1020pt: an open Duo either way up, an iPad mini, Split
  View): equal halves, so on a Duo the seam between them is the fold. The list
  and one pane; or, with the row's split button (also a swipe action and a
  context-menu item, **Open beside**), two sessions side by side with the list
  put away. The pane's bar brings the list back and closes the pane.
- **Three columns** (1020pt and up: an iPad in landscape): the list stays beside
  both panes.

`WorkspaceModel` is the same state in both shapes, so folding and unfolding
moves nothing: the focused pane becomes the pushed detail and back, each
conversation keeps its scroll position and draft, and the open panes are
restored with the scene (`@SceneStorage`). Deep links, notifications and "Open"
from other tabs land in a pane when the workspace is wide.

What an open Duo gives an app depends on the SDK it was built with:

| Built with           | On the open inner display                                           |
| -------------------- | ------------------------------------------------------------------- |
| Xcode 26 and earlier | Scaled phone layout                                                 |
| Xcode 27.0           | Fills the display, inset below the status bar; bars stay horizontal |
| Xcode 27.1 and later | Edge to edge, with the navigation and tab bars down the side        |

The app is ready for the last row without code that needs it: bars are standard
toolbars whose items are `Label`s (a vertical bar shows icon and title; a
custom principal view such as the session title falls back to the screen's
`navigationTitle`), every orientation is supported, nothing reads `UIScreen.main`, and layout
follows the width it is given rather than the device (the one idiom check is
the iPad's tab bar, below). So **keep new toolbar items as `Label`s and set a `navigationTitle` on
every screen**. On iPad the tab bar is kept at the bottom (the floating top bar
would sit on the columns' own navigation bars).

### Testing the layout

There is no Duo simulator in Xcode 27.0. Debug builds can draw the whole app
in a centred canvas of any size inside a larger simulator, which gives the real
size classes and widths of the Duo's displays on a 13-inch iPad simulator held
upright:

```bash
xcrun simctl launch --terminate-running-process <ipad-13-uuid> dev.optio.ios \
  --optio-ui-test-server=http://127.0.0.1:4972 --optio-dev-canvas=669x951   # open, upright
#                                              --optio-dev-canvas=951x669   # open, on its side
#                                              --optio-dev-canvas=466x678   # closed
```

It is a stand-in for geometry only: the hinge, the vertical bars and the
system's own insets need a Duo or its simulator. `--optio-ui-test-server=` pairs
with a dev lab without the sign-in form (both are launch arguments because Xcode
27 relaunches a UI-test app without its launch environment).

The layout suites run against the showcase lab with long conversations played
by `scripts/lab-playback.mjs` (the real Local protocol, fictional sessions, runs
nothing). From the repository root:

```bash
bash apps/android/scripts/test-api.sh start --port 4972 --no-seed
node scripts/showcase/seed.mjs --lab 4972
node apps/ios/scripts/lab-playback.mjs 4972 &

cd apps/ios
export TEST_RUNNER_OPTIO_UITEST_SERVER_URL=http://127.0.0.1:4972
export TEST_RUNNER_OPTIO_UITEST_ROW_A="Polish the checkout experience"
export TEST_RUNNER_OPTIO_UITEST_ROW_B="billing"
# Two sessions side by side, at the Duo's open size (any 13-inch iPad simulator):
TEST_RUNNER_OPTIO_UITEST_CANVAS=669x951 xcodebuild test -project Optio.xcodeproj -scheme Optio \
  -destination "platform=iOS Simulator,id=<ipad-13-uuid>" -only-testing:OptioUITests/WorkspaceUITests
# The conversation stays put through rotation, keyboard, background and flings (an iPhone simulator):
xcodebuild test -project Optio.xcodeproj -scheme Optio \
  -destination "platform=iOS Simulator,id=<iphone-uuid>" -only-testing:OptioUITests/TranscriptPinUITests
```

`TEST_RUNNER_OPTIO_UITEST_SHOT_DIR=<dir>` saves each step as a PNG. Without the
canvas variable `WorkspaceUITests` uses the simulator's own size (an iPad mini
is two columns) and also rotates. Both suites skip when the variables are
unset. Stop the lab with `kill` on the playback process and
`bash apps/android/scripts/test-api.sh stop --port 4972`.

## Cross-tab navigation

`AppRouter` (App/AppRouter.swift) lives in the environment. Call
`router.open(.machines)` or `router.openWork(.recurring)` from anywhere to
switch tabs; the target hub reads and clears `pendingSection` (and the Work
screen `pendingWorkView`) to select its sub-section.

## CI

`scripts/check-swift-types.sh` (the "Swift types in sync" step of CI's Checks job) fails the build when
`SharedTypes.swift` is stale relative to `packages/shared/src/types`. The app
itself is not built in CI yet (needs a macOS runner).

## App icon

`Design/app-icon.svg` is the source (lucide `bot` glyph, ISC licensed, on the
Optio purple). Re-export with Quick Look and flatten (no alpha):

```bash
qlmanage -t -s 1024 -o /tmp/icon Design/app-icon.svg
sips -s format jpeg /tmp/icon/app-icon.svg.png --out /tmp/icon.jpg
sips -s format png /tmp/icon.jpg --out Optio/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png
```

### Dark and tinted appearances (iOS 18+)

`AppIcon.appiconset/Contents.json` also declares a `dark` and a `tinted`
luminosity variant, rendered from `Design/app-icon-dark.svg` and
`Design/app-icon-tinted.svg`. Both are glyph-only on a **transparent**
background (the system supplies the dark backing / the user's tint colour).
Quick Look composites SVGs onto opaque white, so render these two with `sharp`
(librsvg, already in the monorepo's pnpm store), which keeps the alpha channel:

```bash
cd ../..   # repo root
SHARP=$(ls -d node_modules/.pnpm/sharp@*/node_modules/sharp | head -1)
for v in dark tinted; do
  node -e "require('./$SHARP')('apps/ios/Design/app-icon-$v.svg').resize(1024,1024).png()
    .toFile('apps/ios/Optio/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-$v.png')"
done
```

Only the light/default PNG must be opaque. Check the compiled catalog with
`xcrun assetutil --info <Optio.app>/Assets.car | grep -i -B2 -A6 appearance`.

### Alternate icons

`Design/icons/<slug>.svg` are the user-selectable alternates (Settings → App →
App icon), rendered with the same opaque recipe into
`AppIcon-<Slug>.appiconset` (registered via
`ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES` in `project.yml`) plus an
`IconPreview-<Slug>.imageset` copy for the in-app thumbnails.
`Design/icons/contact-sheet.png` shows them all at 120px.

### Agent workspace UI checks

Run `node apps/ios/scripts/agent-ui-fixture.mjs` from the repository root to
start a loopback-only, in-memory HTTP/WebSocket fixture on port 4978. Then run
`OptioAssistantWorkspaceUITests` with
`TEST_RUNNER_OPTIO_UITEST_AGENT_SERVER_URL=http://127.0.0.1:4978` in the
environment of `xcodebuild test`. The suite checks switching, per-session drafts, search, queued
messages, approvals, rename, guarded ending, and keyboard layout. It also saves
screenshots in the result bundle. Restart the fixture between runs to restore
its sample conversations. It never runs an agent or touches a real workspace.

The same fixture supports
`MobileDesignUITests/testRepoLoadSurvivesLayoutSwitchAndCompactNavigation`.
It holds the repository list while the test switches to Compact and edits
the branch in Where. Releasing the response should populate the picker and
preserve that edit.
