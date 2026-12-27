# Conversational work creation

Open **Optio Agent** in the sidebar. Describe the work, or click **Dictate**,
stop recording, review the draft, and send. For example:

> Start a Codex session on my Mac in the Optio repo to investigate the login issue.

Optio discovers repositories and paired machines, asks about ambiguous destinations,
and proposes work through the Optio controller MCP and the same work service as the
form. The review card shows When, Where, Who, Then and the prompt. Approval executes
the tool once and the response links to the work. Settings → Agents → Optio agent
controls the harness, its options, enabled controller tools and write approvals.

Each Optio Agent conversation is an ordinary **waits for me** pod work session with an Optio prompt and
controller MCP access. The floating panel and its **Open in session** icon show
the same saved conversation at `/work/:id`. Older `/sessions/:id` links redirect there,
including terminal pane selections. Use **All work** to return to the unified list. It supports Claude Code, Codex, Copilot, Gemini,
OpenCode, Cursor and Pi through the existing harness command and credential machinery
(Pi needs an Anthropic, OpenAI or Gemini API key secret in the workspace — the turn
fails with "Pi needs one of … as a secret" without one).
Changing the harness applies on the next request. Each request launches a harness
turn with the saved conversation; it does not migrate a provider's native session
or automatically replay an interrupted request.

Ask “Which subagents are still running in my session?” or “What did the failed
child report?” With the two subagent discovery tools enabled, Optio can inspect
your saved Claude Code and Codex children on a machine or in a pod. Usage may
be unavailable. Follow-ups go to the parent conversation.

For larger requests the Optio Agent can propose a team: several agents started from
one plan you approve on one card, shown under **Team**, with limits on number, spend
and time. Their reports return to this conversation. After the agent reads one, changes in
that turn need your approval. See [Agent teams](agent-teams.md).

## Where a turn runs

Every turn runs in an **isolated agent pod per conversation**, using the same
harness credentials and scoped controller MCP grants as other pod work. Native
shell and filesystem tools remain available to a harness, so a prompt or MCP
allowlist cannot safely confine it inside the API container. The API image no
longer includes agent harnesses or an agent home.

The former `api-pod` placement is removed. Existing
`OPTIO_ASSISTANT_PLACEMENT=api-pod`, `OPTIO_ASSISTANT_IN_POD_MAX`, and Helm
`optio.assistant.*` settings are ignored; they cannot restore execution in the API
process. The standalone process runtime remains available to trusted callers,
but interactive sessions never select it.

The optional legacy dedicated Optio pod (`optio.enabled`) is not used by these
turns. Pod startup, harness credentials and provider errors appear in the
conversation. The controller grants expire with their turn and remain restricted
to its owner and workspace; no user API token is forwarded into the pod.

Conversation history and pending approvals survive refresh and reconnect. Several
clients can view the same session. Send another message while it is working to queue
it: pending messages persist on the server, appear on every client, and execute in
order with one active turn. Remove a queued message before it starts; up to 20 can
wait. Reconnecting never replays a started turn. Approval
decisions are single-use and synchronized between clients. Clear conversation is
available after the current request, queued messages and approvals finish. Closing the panel
keeps its connection; dismissing the native assistant disconnects its viewer.
Neither operation automatically retries a message or an action.

## Message board

With a board configured, the Optio Agent can read it, ask other agents for work and hear
back in the conversation that asked. All conversations share one signed address. Board
posts appear in a box of their own, never as your message. Once a conversation has read
anything from the board, every change and every post asks first, until you start a new
conversation. Clear doesn't reset it. See [The Optio Agent on the board](motepost.md#the-optio-agent-on-the-board).

## Multiple sessions and panel layout

The web panel keeps the selected conversation and nearby tabs in a single header.
Tabs adapt to the panel width without horizontal scrolling. **All sessions** opens
a searchable list inside the panel; its indicator calls out approvals or replies
in sessions outside the visible tabs. **+** starts an independent
session: its own history, pod, queue, approvals, and connection. Several sessions
can work at once. Tabs show working, approval, disconnected, and unread-reply
indicators, including while another tab is selected. Switching tabs or minimizing
the panel keeps their connections running. The sidebar shows when an agent is working.

Open **Details** in the footer to rename, clear, or end a session in an inline view;
Escape or the back arrow returns to the conversation without losing its draft.
An unnamed session takes its first request as its
title. Ending an idle session removes its tab; its saved history
remains in Work. Running sessions and sessions with queued messages or pending
approvals must finish before the panel offers this action. Sessions are private to
the exact user and workspace, including when selected by id. The server lists them
again after refresh; the browser remembers the selected tab and keeps a separate
draft for each conversation in session storage.

The header contains session navigation, new session, and minimize. The footer keeps
agent identity, docking, opening the full workspace, and session details directly
accessible. There are no floating control menus. On desktop, drag the panel's right edge, top edge, or top-right corner to resize it.
The same handles accept arrow keys (Shift for larger steps). The floating panel
opens at the bottom left beside the sidebar launcher, leaves a 12px margin, and follows the sidebar's width. Size is remembered and constrained again when the viewport changes.
**Dock assistant** in the footer places it between the sidebar and the page, where the right edge resizes its width.
Below 1024px it floats; on phones it fills the screen.

Each conversation reconnects its viewer with bounded exponential backoff after a
connection loss and restores server history and approvals. Reconnecting never
resends messages, decisions, or clear-history requests. After repeated failures,
use Reconnect. An interrupted turn remains subject to the existing session recovery
rules; reconnecting does not restart it.

`GET/POST /api/optio/sessions` lists/creates conversations; `PATCH/DELETE
/api/optio/sessions/:id` renames/ends one. `/ws/optio/chat?sessionId=<id>` attaches
that exact conversation. The no-id WebSocket still opens one stable default for
legacy/native clients. The `assistant_default` flag narrows the old uniqueness
constraint to that default; migration preserves every existing conversation.

The iOS and Android apps have a dedicated **Optio Agent** tab, alongside Overview,
Work, Library and More. Insights remains available in More. They
show the same conversation and approval cards. Use the system keyboard's microphone
for dictation. Drafts stay local to the client; saved history comes from the session.

## Dictation prototype

This version uses browser `SpeechRecognition` / `webkitSpeechRecognition` with
interim results. Final words append to an editable draft; neither speech nor stopping
the microphone sends the message. Closing the panel stops listening. Microphone
errors leave typed text intact. Dictation can edit a draft even while chat is disconnected or busy. Unsupported browsers, silent endings and startup/finish timeouts show an explanation; speech-service failures are distinguished from denied microphone access.

It needs a secure context (HTTPS or localhost), microphone permission and a browser
with speech recognition. Browser support and service availability vary. The browser
may send audio to its speech provider; Optio receives only the text you send. Use OS
keyboard dictation or typing when browser recognition is unavailable. Dictate is
disabled in that case, with the explanation in its tooltip.

For broader browser support, the next step is a MediaRecorder capture and authenticated
server transcription endpoint, with explicit provider configuration, upload limits,
and short-lived audio handling. That would replace the recognition hook while keeping
the same draft → review → send interaction. A continuous voice conversation would be
a separate interaction, including interruption and spoken responses.

Reference: [MDN SpeechRecognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition).

## Implementation and verification

- `session-harness-service.ts`: ordinary session creation and shared harness execution.
- `harness-session-chat.ts`: WebSocket presentations for the panel and session page.
- `controller-mcp.ts` and `controller-auth.ts`: controller tools and scoped turn credentials.
- `session-tool-approval.ts`: durable, single-use approvals.
- `use-dictation.ts`: browser microphone lifecycle and editable transcription draft.

Integration tests cover private session creation, turn credential revocation and a
real MCP work creation gated by approval. Pipeline tests run the real server with
the fake runtime, restoring history, deduplicating requests and switching between
Claude Code and Cursor. Browser tests cover dictation, approval cards, real saved
history, concurrent sessions, draft and approval isolation, resizing, docking and narrow layouts in Chromium and Firefox. Other harnesses use
the command, environment and parser tests shared with other pod work. These tests
do not establish live provider availability or microphone quality.

## Preview an Optio update

Ask **“Can you update this Optio instance?”** or **“What version is available?”**
The agent can show the running version, latest published release, check time
and upgrade requirements. A card in conversation history is a snapshot.
Ask again for a new check. The Overview also shows a preview for an available
update, a local build or an unavailable release service.

**Updates are read-only.** No deployment changes start from the card or a
reply in chat. The old `POST /api/cluster/update` returns 409 for eligible
callers. It previously changed two image tags outside Helm. Use your
deployment’s upgrade process and the release notes. Enrollment and backup
status are unverified until a trusted updater can check them. Before converting
a local installation, reconcile chart values with the live images, keep the
existing encryption key and [database major version](postgres-18.md), and
[verify a fresh backup](backup.md). This check leaves Optio Local alone.

With sign-in enabled, the preview requires a signed-in deployment admin who
is also an admin in the current workspace. A founding workspace admin with
no deployment admin assignment cannot preview updates. With sign-in disabled,
a local user gets the same redacted, read-only information. The preview never
returns namespaces, pod names, arbitrary image references or credentials.
It can detect local image overrides on the API pod, but a matching version
number does not prove the whole Helm release matches.

The `optio_plan_instance_update` and `optio_get_instance_update` tools are
available only in Optio Agent conversations under this policy and the
configured tool allowlist. Both take no arguments. Neither can install
anything, even if routine write confirmations are off. Other work and personal
access tokens cannot use the tools. An upgrade token carries the original
sign-in method. Each queued message keeps its own login reference, and a
delegated message has no preview permission. Signing out or losing admin
access stops the preview even during a release check.

Only the authorized Ask Optio panel can show or replay the card. The plan
stays out of ordinary chat history and the model's conversation context.
The web also uses `GET /api/cluster/update-plan`.
Existing version clients can continue to use `GET /api/cluster/version`.

The API checks the [latest published GitHub release](https://docs.github.com/en/rest/releases/releases#get-the-latest-release)
of `jonwiggins/optio` instead of looking at API image tags. Only published stable
`vX.Y.Z` tags qualify. Checks are cached per replica for 15 minutes. If discovery
fails, the latest release becomes unknown and a new check is possible after
one minute. A release listing alone cannot verify chart or image provenance.
[Disable release checks](air-gapped.md#update-check) to prevent outbound
release requests.
